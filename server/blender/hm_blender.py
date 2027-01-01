# R192: 3D models with Blender (tool make_3d_model). Started by services/blender.ts as
#   blender --background --factory-startup --python hm_blender.py -- <job.json>
# It reads the AI's script (plain Python, 1 unit = 1 mm, Z up, front = -Y), checks it, runs it with the modelling helpers
# below, and writes the files (glb, stl, 3mf, obj, blend), a four-view picture and result.json next to the job.
# The script runs as the unprivileged build user in its own folder; the import list is a second fence, not the only one.
import re
import ast
import functools
import json
import math
import os
import random
import sys
import traceback
import zipfile

import bmesh
import bpy
import numpy as np
from mathutils import Matrix, Vector
from mathutils.bvhtree import BVHTree

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    import hm_steps  # R292: tells the chat's live view what happens; the build never needs it
except Exception:  # noqa: BLE001
    hm_steps = None

SCRIPT = 'model.py'
HEAD_TURNS = False  # the script cuts the head loose with joint()


class ModelError(Exception):
    """A mistake in the script, said in one plain sentence."""


# ---- The fence -----------------------------------------------------------------------------------------------------

ALLOWED_IMPORTS = {'bpy', 'bmesh', 'mathutils', 'math', 'random'}
NO_NAMES = {'open', 'exec', 'eval', 'compile', '__import__', 'globals', 'locals', 'vars', 'input', 'breakpoint', 'getattr', 'setattr', 'delattr'}
NO_BPY_OPS = {'wm', 'script', 'export_scene', 'import_scene', 'export_mesh', 'import_mesh', 'image', 'render', 'sound', 'text', 'preferences', 'extensions', 'file', 'outliner'}
NO_BPY = {'utils', 'app', 'msgbus', 'path'}
NO_DATA = {'libraries', 'images', 'sounds', 'movieclips', 'texts', 'fonts', 'cache_files', 'volumes'}


def dotted(node):
    out = []
    while isinstance(node, ast.Attribute):
        out.append(node.attr)
        node = node.value
    if isinstance(node, ast.Name):
        out.append(node.id)
    return list(reversed(out))


def check(tree):
    for n in ast.walk(tree):
        line = getattr(n, 'lineno', 0)
        if isinstance(n, ast.Call):
            # The same option twice in one call: the last one counts (Python itself refuses the whole script).
            last = {k.arg: k for k in n.keywords if k.arg}
            n.keywords = [k for k in n.keywords if not k.arg or last[k.arg] is k]
        if isinstance(n, ast.BinOp) and isinstance(n.op, (ast.Mult, ast.Div)):
            # (0, 0, 1) * 0.2 means a point.
            for side in ('left', 'right'):
                v = getattr(n, side)
                if isinstance(v, ast.Tuple) and len(v.elts) == 3:
                    setattr(n, side, ast.copy_location(ast.Call(ast.copy_location(ast.Name('_point', ast.Load()), v), [v], []), v))
        if isinstance(n, ast.Import):
            for a in n.names:
                if a.name.split('.')[0] not in ALLOWED_IMPORTS:
                    raise ModelError(f'line {line}: import {a.name} is not allowed (only bpy, bmesh, mathutils, math, random)')
        elif isinstance(n, ast.ImportFrom):
            if (n.module or '').split('.')[0] not in ALLOWED_IMPORTS:
                raise ModelError(f'line {line}: import from {n.module} is not allowed (only bpy, bmesh, mathutils, math, random)')
            if n.module == 'bpy':
                raise ModelError(f'line {line}: write "import bpy" and use bpy.… in full')
        elif isinstance(n, ast.Name) and n.id in NO_NAMES:
            raise ModelError(f'line {line}: {n.id}() is not allowed in a model script')
        elif isinstance(n, ast.Attribute):
            if n.attr.startswith('__'):
                raise ModelError(f'line {line}: {n.attr} is not allowed in a model script')
            d = dotted(n)
            if len(d) >= 2 and d[0] == 'bpy' and d[1] in NO_BPY:
                raise ModelError(f'line {line}: bpy.{d[1]} is not allowed in a model script')
            if len(d) >= 3 and d[:2] == ['bpy', 'ops'] and d[2] in NO_BPY_OPS:
                raise ModelError(f'line {line}: bpy.ops.{d[2]} is not needed: HiveMind saves the files and makes the picture itself')
            if len(d) >= 3 and d[:2] == ['bpy', 'data'] and d[2] in NO_DATA:
                raise ModelError(f'line {line}: bpy.data.{d[2]} is not allowed in a model script')


def late_positions(src):
    """ball("a", at=(0,0,0), 6, "red"): Python refuses a value after a named option. Each such value gets a name (_late0, _late1, …)
    here; name_late() then gives it the next open option of that helper. None when there is nothing to mend."""
    import io
    import tokenize
    starts = [0]
    for l in src.splitlines(True):
        starts.append(starts[-1] + len(l))
    where = lambda p: starts[p[0] - 1] + p[1]
    put, stack, before = [], [], None
    skip = {tokenize.NL, tokenize.COMMENT, tokenize.NEWLINE, tokenize.INDENT, tokenize.DEDENT}
    try:
        toks = [t for t in tokenize.generate_tokens(io.StringIO(src).readline) if t.type not in skip]
    except (tokenize.TokenError, SyntaxError):
        return None
    for i, t in enumerate(toks):
        # The first word of an argument of a call.
        if stack and stack[-1]['call'] and stack[-1]['fresh'] and t.string not in ')':
            stack[-1]['fresh'] = False
            named = t.type == tokenize.NAME and i + 1 < len(toks) and toks[i + 1].string == '='
            if named:
                stack[-1]['named'] = True
            elif stack[-1]['named'] and t.string not in ('*', '**'):
                put.append((where(t.start), f"_late{stack[-1]['late']}="))
                stack[-1]['late'] += 1
        if t.type == tokenize.OP and t.string in '([{':
            call = t.string == '(' and before is not None and (before.type == tokenize.NAME and before.string not in ('in', 'and', 'or', 'not', 'if', 'else', 'for', 'return', 'lambda') or before.string in (')', ']'))
            stack.append({'call': call, 'fresh': True, 'named': False, 'late': 0})
        elif t.type == tokenize.OP and t.string in ')]}' and stack:
            stack.pop()
        elif t.string == ',' and stack:
            stack[-1]['fresh'] = True
        before = t
    if not put:
        return None
    for at, text in reversed(put):
        src = src[:at] + text + src[at:]
    return src


def name_late(tree):
    import inspect
    for n in ast.walk(tree):
        late = [k for k in getattr(n, 'keywords', []) if isinstance(n, ast.Call) and k.arg and re.fullmatch(r'_late\d+', k.arg)]
        if not late:
            continue
        f = HELPERS.get(n.func.id) if isinstance(n.func, ast.Name) else None
        names = [p.name for p in inspect.signature(f).parameters.values() if p.kind == p.POSITIONAL_OR_KEYWORD or p.kind == p.KEYWORD_ONLY] if f else []
        given = {k.arg for k in n.keywords}
        free = [x for x in names[len(n.args):] if x not in given]
        if len(free) < len(late):
            who = n.func.id if isinstance(n.func, ast.Name) else 'this call'
            raise ModelError(f'line {n.lineno}: in {who}(…) a value without a name stands after a named option: put the values without a name first' + (f', as in {who}({", ".join(names)})' if names else ''))
        for k, x in zip(late, free):
            k.arg = x
        print(f'HM-NOTE line {n.lineno}: {n.func.id}: a value stood after a named option; it was read as {", ".join(free[:len(late)])}')


# ---- Small tools ---------------------------------------------------------------------------------------------------

COLOURS = {
    'white': (0.9, 0.9, 0.9), 'black': (0.03, 0.03, 0.03), 'grey': (0.42, 0.42, 0.42), 'gray': (0.42, 0.42, 0.42), 'silver': (0.65, 0.66, 0.68),
    'red': (0.75, 0.06, 0.05), 'green': (0.08, 0.45, 0.12), 'blue': (0.06, 0.2, 0.7), 'yellow': (0.92, 0.7, 0.05), 'orange': (0.9, 0.32, 0.03),
    'purple': (0.35, 0.12, 0.55), 'pink': (0.9, 0.4, 0.55), 'brown': (0.28, 0.14, 0.06), 'beige': (0.75, 0.62, 0.45), 'gold': (0.8, 0.55, 0.12),
    'cream': (0.88, 0.8, 0.62), 'tan': (0.6, 0.42, 0.25), 'cyan': (0.05, 0.6, 0.7), 'teal': (0.03, 0.38, 0.38), 'lime': (0.4, 0.75, 0.08),
    'navy': (0.03, 0.06, 0.25), 'maroon': (0.35, 0.03, 0.05), 'magenta': (0.75, 0.08, 0.5), 'violet': (0.45, 0.2, 0.7), 'skin': (0.82, 0.55, 0.42),
    'wood': (0.36, 0.17, 0.06), 'wooden': (0.36, 0.17, 0.06), 'oak': (0.5, 0.29, 0.12), 'walnut': (0.2, 0.09, 0.04), 'copper': (0.62, 0.27, 0.12),
    'bronze': (0.45, 0.27, 0.09), 'brass': (0.7, 0.48, 0.14), 'steel': (0.5, 0.52, 0.55), 'metal': (0.5, 0.52, 0.55), 'chrome': (0.65, 0.66, 0.68),
    'turquoise': (0.05, 0.55, 0.52), 'olive': (0.25, 0.27, 0.05), 'ivory': (0.88, 0.85, 0.72), 'glass': (0.6, 0.75, 0.82), 'stone': (0.4, 0.38, 0.35),
}
DEFAULT_COLOUR = (0.5, 0.56, 0.64)
PARTS = []  # the names the script made, in order
SAID_COLOUR = set()
EATEN = {}  # parts that went into a join: (the part, its name, from, to, how light): a script often names them once more
LIFTED = {}  # a mascot(): how far its thing went up onto the legs, where it stood, and the parts that were made before it
OPTS = {'earlier': None}
GRIP_NAMES = r'hilt|handle|grip|pommel|haft'  # what a hand holds a thing by
EYES = []  # eyes and pupils the script made itself, outside creature() and mascot()
EYE_NAMES = r'(^|_)(left|right)?(eye(ball)?s?|pupils?)(?!_?(brow|lid|lash|patch|hole|socket|slit|cut|mask|ring))(_|\d|$)'


def num(v, what='number'):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise ModelError(f'{what} must be a number, not {v!r}')
    return float(v)


def vec(v, what='position'):
    if isinstance(v, (int, float)):
        raise ModelError(f'{what} must be (x, y, z), not {v!r}')
    v = tuple(v)
    if len(v) != 3:
        raise ModelError(f'{what} must have three numbers (x, y, z), it has {len(v)}')
    return Vector([num(c, what) for c in v])


def rng(v, what):
    v = tuple(v) if not isinstance(v, (int, float)) else ()
    if len(v) != 2:
        raise ModelError(f'{what} must be (start, end) in mm')
    a, b = sorted((num(v[0], what), num(v[1], what)))
    if b - a < 1e-4:
        raise ModelError(f'{what} has no length: ({v[0]}, {v[1]})')
    return a, b


def rgb(c):
    if c is None:
        return None
    if isinstance(c, str):
        s = c.strip().lower()
        if s.startswith('#') and len(s) in (4, 7):
            h = s[1:] if len(s) == 7 else ''.join(x * 2 for x in s[1:])
            try:
                return tuple((int(h[i:i + 2], 16) / 255) ** 2.2 for i in (0, 2, 4))
            except ValueError:
                raise ModelError(f'{c!r} is no colour')
        for w in reversed(s.replace('-', ' ').replace('_', ' ').split()):
            if w in COLOURS:
                k = 0.45 if s.startswith('dark') else 1
                base = tuple(x * k for x in COLOURS[w])
                return tuple(x + (0.9 - x) * 0.45 for x in base) if s.startswith('light') else base
        if s and s not in SAID_COLOUR:
            SAID_COLOUR.add(s)
            say(f'{c!r} is no colour name here, so that part is plain grey: use a basic name ("brown") or "#8b4513"')
        return DEFAULT_COLOUR
    if isinstance(c, (int, float)):
        raise ModelError(f'a colour is a name like "red", "#ff8800" or (r, g, b), not {c!r}')
    c = tuple(c)
    if len(c) < 3:
        raise ModelError('a colour is a name like "red", "#ff8800" or (r, g, b)')
    v = [num(x, 'colour') for x in c[:3]]
    if max(v) > 1:
        v = [x / 255 for x in v]
    return tuple(min(1, max(0, x)) for x in v)


def material(c, roughness=0.55, metallic=0.0):
    c = tuple(round(x, 4) for x in (c or DEFAULT_COLOUR))
    name = 'c_%02x%02x%02x_%d_%d' % (*[int(x * 255) for x in c], int(roughness * 100), int(metallic * 100))
    m = bpy.data.materials.get(name)
    if m:
        return m
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    m.diffuse_color = (*c, 1)
    b = m.node_tree.nodes.get('Principled BSDF')
    b.inputs['Base Color'].default_value = (*c, 1)
    b.inputs['Roughness'].default_value = roughness
    b.inputs['Metallic'].default_value = metallic
    return m


def link(me, name, colour=None):
    name = str(name or 'part').strip().replace(' ', '_')[:50]
    o = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(o)
    if colour is not None or not me.materials:
        me.materials.clear()
        me.materials.append(material(rgb(colour)))
    PARTS.append(o.name)
    if not OPTS.get('figure') and not name.startswith('_') and re.search(EYE_NAMES, name.lower()):
        EYES.append(name)
    return o


def from_bm(bm, name, colour=None, smooth=True):
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new(str(name))
    bm.to_mesh(me)
    bm.free()
    o = link(me, name, colour)
    if smooth:
        soften(o)
    return o


def soften(o, angle=35):
    me = o.data
    if not len(me.polygons):
        return
    me.shade_smooth()
    me.set_sharp_from_angle(angle=math.radians(angle))


def obj(o, what='part'):
    # on=body means the whole figure: its torso (an eye or hair: its head); on=body.horns: the first one.
    if isinstance(o, (list, tuple)) and not isinstance(o, P) and ('on' in what.split(':')[0].split() or ': on' in what):
        o = (o.head if what.startswith(('hair', 'eye')) else o.torso) if isinstance(o, Body) else next(iter(flat_list(o)), o)
    if isinstance(o, str):
        o = bpy.data.objects.get(o.replace(' ', '_'))
    if not isinstance(o, bpy.types.Object):
        raise ModelError(f'{what} must be a part you made (the value a helper gave back)')
    return o


def flat_list(parts):
    out = []
    for p in parts:
        if isinstance(p, (list, tuple)):
            out.extend(flat_list(p))
        elif p is not None:
            out.append(obj(p))
    return out


def bake(o):
    """Modifiers, curves, text, metaballs and the object's own place become one plain mesh in world mm."""
    bpy.context.view_layer.update()
    ev = o.evaluated_get(bpy.context.evaluated_depsgraph_get())
    me = bpy.data.meshes.new_from_object(ev, preserve_all_data_layers=True, depsgraph=bpy.context.evaluated_depsgraph_get())
    me.transform(o.matrix_world)
    if o.matrix_world.determinant() < 0:
        me.flip_normals()
    if o.type == 'MESH':
        carry_grip(o, o.matrix_world)
        o.modifiers.clear()
        o.data = me
        o.parent = None
        o.matrix_world = Matrix.Identity(4)
        return o
    n = bpy.data.objects.new(o.name + '_mesh', me)
    for c in o.users_collection:
        c.objects.link(n)
    name = o.name
    bpy.data.objects.remove(o)
    n.name = name
    return n


def carry_grip(o, m):
    """The grip a joined part remembers (see grip_of) goes along with its mesh. Two points, not marks on the skin: a boolean or a remesh makes new skin."""
    g = o.get('hm_grip')
    if g is not None:
        g = list(g)
        o['hm_grip'] = [c for p in (g[:3], g[3:]) for c in m @ Vector(p)]
    carry_memo(o, m)


def place(o, m):
    """Moves, turns or sizes the mesh of a part, and what it remembers."""
    o.data.transform(m)
    carry_grip(o, m)
    move_joints(o, m)


def grip_of(xs):
    """Where these parts together are held: (the middle of the handle, the middle of the rest), or None when nothing is named like a handle."""
    at, rest = [], []
    for x in xs:
        lo, hi = bounds(x)
        g = x.get('hm_grip')
        g = [Vector(list(g)[:3]), Vector(list(g)[3:])] if g is not None else None
        if g and (g[0] - g[1]).length > 1e-4:
            at.append(g[0])
            rest.append(g[1])
        elif g or re.search(GRIP_NAMES, x.name.lower()):
            at += [lo, hi]
        else:
            rest += [lo, hi]
    if not at:
        return None
    mid = lambda ps: Vector([(min(p[i] for p in ps) + max(p[i] for p in ps)) / 2 for i in range(3)])
    return mid(at), mid(rest or at)


def remember_grip(o, grip):
    if grip:
        o['hm_grip'] = [*grip[0], *grip[1]]


def drop(o):
    if o.name in PARTS:
        PARTS.remove(o.name)
    bpy.data.objects.remove(o)


def bounds(o):
    if not len(o.data.vertices):
        return Vector((0, 0, 0)), Vector((0, 0, 0))
    co = np.empty(len(o.data.vertices) * 3, 'f')
    o.data.vertices.foreach_get('co', co)
    co = co.reshape(-1, 3)
    return Vector(co.min(0).tolist()), Vector(co.max(0).tolist())


def turned(o, turn, about=None):
    if not turn:
        return o
    t = vec(turn, 'turn')
    lo, hi = bounds(o)
    c = vec(about, 'about') if about is not None else (lo + hi) / 2
    m = Matrix.Translation(c) @ Matrix.Rotation(math.radians(t.z), 4, 'Z') @ Matrix.Rotation(math.radians(t.y), 4, 'Y') @ Matrix.Rotation(math.radians(t.x), 4, 'X') @ Matrix.Translation(-c)
    place(o, m)
    return o


# ---- Helpers the script uses ---------------------------------------------------------------------------------------

def no_on(how):
    """box, cylinder, cone and limb have their own start and end: on= has no clear meaning there, so the error shows the call that works."""
    def wrap(f):
        @functools.wraps(f)
        def g(*a, **k):
            if k.pop('on', None) is not None:
                raise ModelError(f'{f.__name__} has no on=. Ask for the point on that part first and build from there: p = on(part, (0, 0, 1)); {how}')
            return f(*a, **k)
        return g
    return wrap


@no_on('box("name", (p[0] - 5, p[0] + 5), (p[1] - 5, p[1] + 5), (p[2] - 1, p[2] + 8), "white")')
def box(name, x, y, z, color=None, radius=0, turn=None):
    (x0, x1), (y0, y1), (z0, z1) = rng(x, 'x'), rng(y, 'y'), rng(z, 'z')
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1)
    s = Vector((x1 - x0, y1 - y0, z1 - z0))
    bmesh.ops.transform(bm, matrix=Matrix.Translation(((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2)) @ Matrix.Diagonal((*s, 1)), verts=bm.verts)
    r = min(num(radius or 0, 'radius'), min(s) / 2 - 0.01)
    if r > 0.01:
        bmesh.ops.bevel(bm, geom=list(bm.edges), offset=r, segments=6, profile=0.5, affect='EDGES', clamp_overlap=True)
        bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-4)
    return turned(from_bm(bm, name, color, smooth=r > 0.01), turn)


def ball(name, at, size, color=None, turn=None, on=None):
    at = vec(at, 'at') if on is None else put_on(on, at)[0]
    s = Vector((size, size, size)) if isinstance(size, (int, float)) else vec(size, 'size')
    if min(s) <= 0:
        raise ModelError('ball: size is the full width, depth and height in mm, each above 0')
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=48, v_segments=24, radius=0.5)
    bmesh.ops.transform(bm, matrix=Matrix.Translation(at) @ Matrix.Diagonal((*s, 1)), verts=bm.verts)
    return turned(from_bm(bm, name, color), turn)


def grid_solid(rows, name, colour=None, smooth=True):
    """Rings of points (same count each; a ring of one point is a tip) → a closed solid."""
    bm = bmesh.new()
    vr = [[bm.verts.new(p) for p in r] for r in rows]
    for a, b in zip(vr, vr[1:]):
        n = max(len(a), len(b))
        for i in range(n):
            j = (i + 1) % n
            if len(a) == 1 and len(b) == 1:
                continue
            f = [a[0], b[i], b[j]] if len(a) == 1 else [a[i], a[j], b[0]] if len(b) == 1 else [a[i], a[j], b[j], b[i]]
            bm.faces.new(f)
    for ring in (vr[0], vr[-1]):
        if len(ring) > 2:
            bm.faces.new(ring)
    return from_bm(bm, name, colour, smooth)


def frames(pts, face=None):
    """A direction and two side vectors per point, without sudden twists. face = the way its thin side looks (an ear)."""
    n = len(pts)
    tan = [((pts[min(i + 1, n - 1)] - pts[max(i - 1, 0)]).normalized() or Vector((0, 0, 1))) for i in range(n)]
    up = Vector((0, 0, 1)) if abs(tan[0].z) < 0.9 else Vector((0, 1, 0))
    u = tan[0].cross(up).normalized()
    if face is not None and tan[0].cross(face).length > 0.2:
        u = tan[0].cross(face).normalized()
    out = []
    for t in tan:
        u = (u - t * u.dot(t))
        u = u.normalized() if u.length > 1e-6 else t.orthogonal().normalized()
        out.append((t, u, t.cross(u).normalized()))
    return out


def curve_points(pts, radii, steps):
    """A smooth line through the points (Catmull-Rom), with the radius along it."""
    if len(pts) == 2:
        return pts, radii
    out, rs = [], []
    for i in range(len(pts) - 1):
        p0, p1, p2, p3 = pts[max(i - 1, 0)], pts[i], pts[i + 1], pts[min(i + 2, len(pts) - 1)]
        for k in range(steps):
            t = k / steps
            out.append(0.5 * ((2 * p1) + (p2 - p0) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (3 * p1 - p0 - 3 * p2 + p3) * t ** 3))
            s = t * t * (3 - 2 * t)
            rs.append(radii[i] * (1 - s) + radii[i + 1] * s)
    return out + [pts[-1]], rs + [radii[-1]]


def points_along(line, n, by_count=False):
    """n points evenly along a line of points (by_count: every piece of the line counts the same, whatever its length)."""
    steps = [1.0 if by_count else (b - a).length for a, b in zip(line, line[1:])]
    whole = sum(steps) or 1.0
    out = []
    for k in range(n):
        want, i = whole * k / (n - 1), 0
        while i < len(steps) - 1 and want > steps[i]:
            want -= steps[i]
            i += 1
        out.append(line[i] + (line[i + 1] - line[i]) * min(1.0, want / (steps[i] or 1.0)))
    return out


@no_on('limb("name", [p - (0, 0, 2), p + (0, 0, 12)], [4, 1], "white")')
def limb(name, points, *rest, radii=None, color=None, round_ends=True, segments=28, flat=1.0, both=False, face=None, fine=10):
    # Points written without the outer brackets, limb("leg", (x,y,z), (x,y,z), [6, 4]), mean the same.
    rest = list(rest)
    if len(points) == 3 and all(isinstance(p, (int, float)) for p in points):
        points = [points]
        while rest and isinstance(rest[0], (list, tuple)) and len(rest[0]) == 3 and len(points) < 2 + sum(isinstance(r, (list, tuple)) for r in rest[1:]):
            points.append(rest.pop(0))
    if rest and radii is None:
        radii = rest.pop(0)
    if rest and color is None:
        color = rest.pop(0)
    if radii is None:
        raise ModelError('limb needs radii: limb("arm", [(x, y, z), (x, y, z)], [6, 4], "green")')
    pts = [vec(p, 'points') for p in points]
    if len(pts) < 2:
        raise ModelError('limb needs at least two points [(x, y, z), (x, y, z), …]')
    rs = [num(radii, 'radii')] * len(pts) if isinstance(radii, (int, float)) else [num(r, 'radii') for r in radii]
    if len(rs) == 2 and len(pts) > 2:
        rs = [rs[0] + (rs[1] - rs[0]) * i / (len(pts) - 1) for i in range(len(pts))]
    if len(rs) != len(pts) and len(rs) > 2:
        # R301 G: 3 radii for 2 points mean thin, thick, thin: the line gets as many points, or the radii are spread over it.
        print(f'HM-NOTE limb {name}: {len(rs)} radii for {len(pts)} points; they were spread evenly over its length')
        if len(rs) > len(pts):
            pts = points_along(pts, len(rs))
        else:
            rs = [r[0] for r in points_along([Vector((r, 0, 0)) for r in rs], len(pts), True)]
    if len(rs) != len(pts):
        raise ModelError(f'limb: {len(pts)} points need {len(pts)} radii, not {len(rs)}: limb("{name}", [{", ".join("(x, y, z)" for _ in pts)}], [{", ".join("r" for _ in pts)}], "green")')
    if max(rs) <= 0:
        raise ModelError('limb: a radius must be above 0')
    for a, b in zip(pts, pts[1:]):
        if (a - b).length < 1e-4:
            raise ModelError('limb: two points after each other are the same')
    fl = num(flat, 'flat')
    if not 0.1 <= fl <= 10:
        raise ModelError('limb: flat is between 0.1 (very flat) and 1 (round)')
    pts, rs = curve_points(pts, rs, fine)
    fr = frames(pts, vec(face, 'face') if face is not None else None)
    ring = lambda c, u, v, r: [c + (u * math.cos(a) + v * math.sin(a) * fl) * r for a in (2 * math.pi * k / segments for k in range(segments))]
    rows = []
    cap = [math.radians(a) for a in (0, 18, 36, 54, 72)]
    t, u, v = fr[0]
    if rs[0] < 0.05:
        rows.append([pts[0]])
    elif round_ends:
        rows.append([pts[0] - t * rs[0]])
        rows += [ring(pts[0] - t * rs[0] * math.cos(a), u, v, rs[0] * math.sin(a)) for a in cap[1:]]
    for p, r, (_, u, v) in zip(pts, rs, fr):
        if r >= 0.05:
            rows.append(ring(p, u, v, r))
    t, u, v = fr[-1]
    if rs[-1] < 0.05:
        rows.append([pts[-1]])
    elif round_ends:
        rows += [ring(pts[-1] + t * rs[-1] * math.cos(a), u, v, rs[-1] * math.sin(a)) for a in reversed(cap[1:])]
        rows.append([pts[-1] + t * rs[-1]])
    o = grid_solid(rows, name, color)
    return [o, mirror(o)] if both and abs((bounds(o)[0].x + bounds(o)[1].x) / 2) > 0.5 else o


@no_on('cylinder("name", p - (0, 0, 1), p + (0, 0, 10), 3, color="white")')
def cylinder(name, start, end, r, r2=None, color=None):
    a, b = vec(start, 'start'), vec(end, 'end')
    if isinstance(r2, str) and color is None and not r2.replace('.', '', 1).isdigit():
        r2, color = None, r2  # cylinder(name, a, b, 4, "brown"): the colour in the place of r2
    r = num(r, 'r')
    r2 = r if r2 is None else num(r2, 'r2')
    if (b - a).length < 1e-4 or max(r, r2) <= 0:
        raise ModelError('cylinder needs two different points and a radius above 0')
    t = (b - a).normalized()
    u = t.orthogonal().normalized()
    v = t.cross(u)
    ring = lambda c, rr: [c] if rr < 0.02 else [c + (u * math.cos(k) + v * math.sin(k)) * rr for k in (2 * math.pi * i / 64 for i in range(64))]
    return grid_solid([ring(a, r), ring(b, r2)], name, color)


def disc(name, at, r, thick=2, color=None, toward=None, dome=0, on=None):
    """A round flat plate lying against a surface: at = the middle of its BACK, toward = where its face looks (the front; with on=part: away from its skin). dome = how far the middle bulges."""
    c, out = (vec(at, 'at'), (0, -1, 0)) if on is None else put_on(on, at)
    r, h, bulge = num(r, 'r'), num(thick, 'thick'), num(dome, 'dome')
    t = vec(out if toward is None else toward, 'toward')
    if t.length < 1e-9 or r <= 0 or h <= 0:
        raise ModelError('disc: r and thick are above 0 and toward is a direction: (0, -1, 0) looks to the front')
    t.normalize()
    u = t.orthogonal().normalized()
    v = t.cross(u)
    e = min(h, r) * 0.35
    ring_ = lambda up, rr: [c + t * up + (u * math.cos(k) + v * math.sin(k)) * rr for k in (2 * math.pi * i / 72 for i in range(72))]
    rows = [ring_(0, r), ring_(h - e, r), ring_(h - e * 0.3, r - e * 0.3), ring_(h, r - e)]
    if bulge > 0:
        rows += [ring_(h + bulge * math.sin(math.radians(a)), (r - e) * math.cos(math.radians(a))) for a in (15, 30, 45, 60, 75)] + [[c + t * (h + bulge)]]
    return grid_solid(rows, name, color)


@no_on('cone("name", p - (0, 0, 1), p + (0, 0, 12), 4, 0, "white")')
def cone(name, start, end, r, r2=0, color=None):
    if isinstance(r2, str) and color is None and not r2.replace('.', '', 1).isdigit():
        r2, color = 0, r2
    return cylinder(name, start, end, r, r2, color)


def tube(name, start, end, r, wall, color=None):
    a, b = vec(start, 'start'), vec(end, 'end')
    r, wall = num(r, 'r'), num(wall, 'wall')
    if not 0 < wall < r:
        raise ModelError('tube: the wall must be thinner than the radius')
    t = (b - a).normalized()
    o = cylinder(name, a, b, r, color=color)
    return cut(o, cylinder('_bore', a - t, b + t, r - wall))


def ring(name, at, r, thick, color=None, turn=None):
    at, r, thick = vec(at, 'at'), num(r, 'r'), num(thick, 'thick')
    n, m = 64, 24
    bm = bmesh.new()
    vs = [[bm.verts.new(at + Vector(((r + thick / 2 * math.cos(q)) * math.cos(p), (r + thick / 2 * math.cos(q)) * math.sin(p), thick / 2 * math.sin(q)))) for q in (2 * math.pi * j / m for j in range(m))] for p in (2 * math.pi * i / n for i in range(n))]
    for i in range(n):
        for j in range(m):
            bm.faces.new([vs[i][j], vs[(i + 1) % n][j], vs[(i + 1) % n][(j + 1) % m], vs[i][(j + 1) % m]])
    return turned(from_bm(bm, name, color), turn)


def lathe(name, profile, at=(0, 0, 0), color=None, segments=72):
    at = vec(at, 'at')
    pts = [(num(p[0], 'profile r'), num(p[1], 'profile z')) for p in profile]
    if len(pts) < 2 or min(p[0] for p in pts) < 0:
        raise ModelError('lathe: profile is [(radius, z), …] from the bottom to the top, radius never below 0')
    if pts[0] == pts[-1] and len(pts) > 3:
        # A closed outline (a wall with thickness): turned around as it is.
        pts = pts[:-1]
        bm = bmesh.new()
        vs = [[bm.verts.new(at + Vector((max(r, 0.001) * math.cos(a), max(r, 0.001) * math.sin(a), z))) for r, z in pts] for a in (2 * math.pi * i / segments for i in range(segments))]
        for i in range(segments):
            for j in range(len(pts)):
                k = (j + 1) % len(pts)
                bm.faces.new([vs[i][j], vs[(i + 1) % segments][j], vs[(i + 1) % segments][k], vs[i][k]])
        bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=0.004)
        return from_bm(bm, name, color)
    rows = [[at + Vector((0, 0, z))] if r < 0.02 else [at + Vector((r * math.cos(a), r * math.sin(a), z)) for a in (2 * math.pi * i / segments for i in range(segments))] for r, z in pts]
    return grid_solid(rows, name, color)


def plate(name, outline, z=(0, 3), color=None, turn=None):
    pts = [(num(p[0], 'outline x'), num(p[1], 'outline y')) for p in outline]
    if len(pts) > 1 and pts[0] == pts[-1]:
        pts.pop()
    if len(pts) < 3:
        raise ModelError('plate: outline is [(x, y), …] with at least three points')
    z0, z1 = rng(z, 'z')
    return turned(grid_solid([[Vector((x, y, h)) for x, y in pts] for h in (z0, z1)], name, color, smooth=len(pts) > 16), turn)


def text3d(name, text, at, size=10, depth=2, color=None, turn=None):
    c = bpy.data.curves.new(str(name), 'FONT')
    c.body = str(text)[:200]
    c.size = num(size, 'size')
    c.extrude = num(depth, 'depth') / 2
    c.align_x = 'CENTER'
    c.align_y = 'CENTER'
    o = bpy.data.objects.new(str(name), c)
    bpy.context.scene.collection.objects.link(o)
    o = bake(o)
    me = o.data
    bpy.data.objects.remove(o)
    o = link(me, name, color)
    weld(o)
    turned(o, turn)
    lo, hi = bounds(o)
    o.data.transform(Matrix.Translation(vec(at, 'at') - (lo + hi) / 2))
    return o


def mesh(name, verts, faces, color=None):
    bm = bmesh.new()
    vs = [bm.verts.new(vec(v, 'verts')) for v in verts]
    for f in faces:
        try:
            bm.faces.new([vs[i] for i in f])
        except (ValueError, IndexError) as e:
            raise ModelError(f'mesh: face {tuple(f)} is not possible ({e})')
    return from_bm(bm, name, color, smooth=False)


def gear(name, teeth, module, height, bore=0, at=(0, 0, 0), color=None):
    teeth = int(num(teeth, 'teeth'))
    module, height = num(module, 'module'), num(height, 'height')
    if teeth < 6:
        raise ModelError('gear: at least 6 teeth')
    at = vec(at, 'at')
    rp, ra, rf = teeth * module / 2, teeth * module / 2 + module, teeth * module / 2 - 1.25 * module
    rb = rp * math.cos(math.radians(20))
    inv = lambda r: math.sqrt(max(0, (r / rb) ** 2 - 1)) - math.acos(min(1, rb / r)) if r > rb else 0
    half = math.pi / (2 * teeth) + inv(rp)
    pts = []
    for i in range(teeth):
        c = 2 * math.pi * i / teeth
        rs = [max(rb, rf) + (ra - max(rb, rf)) * k / 6 for k in range(7)]
        side = [(r, half - inv(r)) for r in rs]
        if rb > rf:
            side.insert(0, (rf, half))
        pts += [(r * math.cos(c - a), r * math.sin(c - a)) for r, a in side]
        pts += [(r * math.cos(c + a), r * math.sin(c + a)) for r, a in reversed(side)]
    o = grid_solid([[at + Vector((x, y, h)) for x, y in pts] for h in (0, height)], name, color, smooth=False)
    if bore:
        cut(o, cylinder('_bore', at + Vector((0, 0, -1)), at + Vector((0, 0, height + 1)), num(bore, 'bore') / 2))
    return o


def thread(name, diameter, pitch, length, at=(0, 0, 0), color=None):
    d, p, n = num(diameter, 'diameter'), num(pitch, 'pitch'), num(length, 'length')
    at = vec(at, 'at')
    deep = 0.6 * p
    seg = 48
    rows_n = max(8, min(1200, int(n / p * 12)))
    rows = []
    for i in range(rows_n + 1):
        z = n * i / rows_n
        edge = min(1, z / p, (n - z) / p)
        row = []
        for k in range(seg):
            f = (z / p - k / seg) % 1
            up = max(0, min(1, (0.5 - abs(f - 0.5)) * 2.6 - 0.15))
            r = d / 2 - deep + deep * up * max(0, edge)
            row.append(at + Vector((r * math.cos(2 * math.pi * k / seg), r * math.sin(2 * math.pi * k / seg), z)))
        rows.append(row)
    return grid_solid(rows, name, color)


def move(part, by):
    o = bake(obj(part))
    place(o, Matrix.Translation(vec(by, 'by')))
    return o


def turn(part, degrees, about=None):
    return turned(bake(obj(part)), degrees, about)


def lean_back(part, degrees):
    """R289: the top goes to the back (+y), turned about the middle of its foot: there is no axis to get wrong."""
    o = bake(obj(part))
    lo, hi = bounds(o)
    return turned(o, (-num(degrees, 'degrees'), 0, 0), ((lo.x + hi.x) / 2, (lo.y + hi.y) / 2, lo.z))


def scale(part, factor, about=None):
    o = bake(obj(part))
    f = Vector((factor,) * 3) if isinstance(factor, (int, float)) else vec(factor, 'factor')
    if min(abs(x) for x in f) < 1e-6:
        raise ModelError('scale: a factor of 0 makes the part vanish')
    lo, hi = bounds(o)
    c = vec(about, 'about') if about is not None else (lo + hi) / 2
    place(o, Matrix.Translation(c) @ Matrix.Diagonal((*f, 1)) @ Matrix.Translation(-c))
    if f.x * f.y * f.z < 0:
        o.data.flip_normals()
    return o


def fit(part, width=None, depth=None, height=None):
    """The part gets exactly this size, standing where it stood; one size given: everything scales along."""
    o = bake(obj(part))
    lo, hi = bounds(o)
    want = [width, depth, height]
    f = [num(w, 'size') / max(1e-6, hi[i] - lo[i]) if w is not None else None for i, w in enumerate(want)]
    given = [x for x in f if x is not None]
    if not given:
        raise ModelError('fit needs width=, depth= or height= in mm')
    rest = given[0] if len(given) == 1 else 1
    return scale(o, [x if x is not None else rest for x in f], ((lo.x + hi.x) / 2, (lo.y + hi.y) / 2, lo.z))


def copy(part, name=None):
    o = bake(obj(part))
    n = link(o.data.copy(), name or o.name)
    if o.get('hm_grip') is not None:
        n['hm_grip'] = list(o['hm_grip'])
    if o.get('hm_memo') is not None:
        n['hm_memo'] = o['hm_memo']
    return n


def mirror(part, name=None, axis='x'):
    """A copy on the other side of the middle (x = 0)."""
    o = copy(part, name)
    i = {'x': 0, 'y': 1, 'z': 2}.get(str(axis).lower())
    if i is None:
        raise ModelError('mirror: axis is "x", "y" or "z"')
    place(o, Matrix.Diagonal([-1 if k == i else 1 for k in range(3)] + [1]))
    o.data.flip_normals()
    return o


def weld(o, dist=None):
    lo, hi = bounds(o)
    bm = bmesh.new()
    bm.from_mesh(o.data)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=dist or max(1e-5, (hi - lo).length * 1e-6))
    bmesh.ops.dissolve_degenerate(bm, dist=1e-6, edges=bm.edges)
    loose = [v for v in bm.verts if not v.link_faces]
    if loose:
        bmesh.ops.delete(bm, geom=loose, context='VERTS')
    bm.to_mesh(o.data)
    bm.free()


def open_edges(me):
    n = np.empty(len(me.loops), 'i')
    me.loops.foreach_get('edge_index', n)
    return int((np.bincount(n, minlength=len(me.edges)) != 2).sum())


def boolean(o, others, how):
    kept = o.data.copy()
    before = open_edges(o.data)
    together = pile(others) if len(others) > 1 else None
    for solver in ('EXACT', 'FAST'):
        for x in [together] if together and solver == 'EXACT' else others:
            m = o.modifiers.new('b', 'BOOLEAN')
            m.operation = how
            m.object = x
            m.solver = solver
            if solver == 'EXACT':
                m.use_self = True
                m.material_mode = 'TRANSFER'
        bake(o)
        tidy(o)
        # A result with holes in its skin: the other solver gets one try.
        if len(o.data.polygons) and (not open_edges(o.data) or before):
            break
        if solver == 'EXACT':
            first = o.data
            o.data = kept.copy()
        elif not len(o.data.polygons) or open_edges(o.data) > open_edges(first):
            o.data = first
    if together:
        drop(together)
    if not len(o.data.polygons):
        raise ModelError(f'nothing is left of {o.name} after this cut: the cutter is bigger than the part')
    soften(o)
    return o


def cut(part, *cutters):
    """Takes the cutters out of the part; the cutters are gone afterwards."""
    o = bake(obj(part))
    xs = [bake(c) for c in flat_list(cutters)]
    if not xs:
        raise ModelError('cut(part, cutter): give the shape to take out')
    lo, hi = bounds(o)
    for x in xs:
        a, b = bounds(x)
        if any(a[i] > hi[i] or b[i] < lo[i] for i in range(3)):
            raise ModelError(f'cut: {x.name} does not touch {o.name} (it is at {spot(a, b)}, the part at {spot(lo, hi)})')
    boolean(o, xs, 'DIFFERENCE')
    for x in xs:
        drop(x)
    return o


def spot(a, b):
    return ', '.join(f'{k} {a[i]:.0f}..{b[i]:.0f}' for i, k in enumerate('xyz'))


def hole(part, at, axis='z', d=4, depth=None, countersink=None):
    o = bake(obj(part))
    p = vec(at, 'at')
    i = {'x': 0, 'y': 1, 'z': 2}.get(str(axis).lower())
    if i is None:
        raise ModelError('hole: axis is "x" (left-right), "y" (front-back) or "z" (up-down)')
    lo, hi = bounds(o)
    high = abs(p[i] - hi[i]) <= abs(p[i] - lo[i]) if i != 1 else abs(p[i] - hi[i]) < abs(p[i] - lo[i])
    face = hi[i] if high else lo[i]
    s = 1 if high else -1
    e = Vector([1 if k == i else 0 for k in range(3)])
    base = Vector([0 if k == i else p[k] for k in range(3)])
    a, b = (face - s * num(depth, 'depth'), face + s) if depth else (lo[i] - 1, hi[i] + 1)
    out = [cylinder('_hole', base + e * a, base + e * b, num(d, 'd') / 2)]
    if countersink:
        c = num(countersink, 'countersink') / 2
        t = c - d / 2
        out.append(cylinder('_sink', base + e * (face - s * t), base + e * (face + s * 0.5), d / 2, c + 0.5))
    return cut(o, out)


def twins(xs):
    """leg_l and leg_r with the same numbers lie in each other: on the picture there is one leg."""
    other = {'l': 'r', 'left': 'right'}
    named = {o.name.split('.')[0].lower(): o for o in xs}
    for n, o in named.items():
        words = n.split('_')
        for i, w in enumerate(words):
            q = named.get('_'.join(words[:i] + [other[w]] + words[i + 1:])) if w in other else None
            if q is None:
                continue
            (a, b), (c, d) = bounds(o), bounds(q)
            if max(max(abs(a[k] - c[k]), abs(b[k] - d[k])) for k in range(3)) < max(0.3, max(b - a) * 0.03):
                x = (a.x + b.x) / 2
                raise ModelError(f'{o.name} and {q.name} are at exactly the same place ({spot(a, b)}): only one of them can be seen. Give one its own side (its middle is now at x = {x:.0f}; think of x = {max(5, max(b.x - a.x, 1) * 0.7):.0f}) and make the other with mirror()')


def face_front(xs):
    """The front is -y: eyes, a mouth or a screen on the back of the body is always a mistake in the sign."""
    main = max(xs, key=lambda o: math.prod(max(0.01, v) for v in bounds(o)[1] - bounds(o)[0]))
    lo, hi = bounds(main)
    for o in xs:
        if o is main or not re.search(r'(^|_)(eyes?|pupils?|smile|mouth|nose|face|screen|display|dial)(_|\d|$)', o.name.split('.')[0].lower()):
            continue
        a, b = bounds(o)
        if (a.y + b.y) / 2 > (lo.y + hi.y) / 2 + (hi.y - lo.y) * 0.3:
            raise ModelError(f'{o.name} is on the BACK of {main.name} (y {a.y:.0f}..{b.y:.0f}): the front is -y, so it belongs at y = {lo.y:.0f}')


def hidden(xs):
    """Which parts lie completely inside another one: nobody sees those."""
    if not 1 < len(xs) <= 60:
        return
    ends = [bounds(x) for x in xs]
    for i, x in enumerate(xs):
        if x.name.startswith('_') or x.get('hm_quiet'):
            continue
        for j, y in enumerate(xs):
            if i == j or any(ends[i][0][k] < ends[j][0][k] or ends[i][1][k] > ends[j][1][k] for k in range(3)):
                continue
            tree, vs = tree_of(y), x.data.vertices
            if all(is_inside(v.co, tree) for v in list(vs)[::max(1, len(vs) // 200)]):
                say(f'{x.name} lies completely inside {y.name}: nobody can see it. {x.name} is at {spot(*ends[i])}, {y.name} at {spot(*ends[j])}: move it out')
                break


def lift_along(xs):
    """An antenna made for the thing on the floor and joined to the mascot afterwards goes up with it onto the legs."""
    for m in list(xs):
        up, lo, hi, before = LIFTED.get(m.name, (0, None, None, ()))
        if not up:
            continue
        for x in xs:
            if x is m or x.name not in before or x.name in LIFTED:
                continue
            a, b = bounds(x)
            if all(a[i] <= hi[i] + 5 and b[i] >= lo[i] - 5 for i in range(3)):
                place(x, Matrix.Translation((0, 0, up)))
                TREES.clear()
                say(f'{x.name} went up {up:.0f} mm with the thing it stands on (mascot lifts it onto its legs)')


def loose_already(name, parts):
    """Parts of a joint() handed to blend() or join() afterwards: melting them would close the joint again, so they stay as they are."""
    names = {j[k] for j in MOVES for k in ('a', 'b', 'pin') if j[k]}
    held = [x for x in flat_list(parts) if isinstance(x, bpy.types.Object) and x.name in names]
    if held:
        say(f'{name}: the parts of a joint stay loose from each other, so nothing was melted together here')
    return held


def join(name, *parts):
    """One solid with the exact shapes and hard seams (technical parts)."""
    held = loose_already(name, parts)
    if held:
        return held[0]
    xs = [bake(p) for p in wanted(parts)]
    if not xs:
        raise ModelError('join(name, part, part, …) needs parts')
    lift_along(xs)
    kept = {id(x): (x.name.split('.')[0], *bounds(x), lightness(x)) for x in xs}
    # Teeth, eyes and claws on a blended skin (thousands of faces): set on it, as in a blend.
    small = []
    if len(xs[0].data.polygons) > 8000:
        size = max(bounds(xs[0])[1] - bounds(xs[0])[0])
        small = [x for x in xs[1:] if max(bounds(x)[1] - bounds(x)[0]) < size * 0.1]
    big = [x for x in xs if x not in small]
    if 1 < len(big) <= 60:
        # One solid: a small gap (an antenna 0.5 mm above its foot) closes, a large one is said.
        attach(big, max(1.0, max((bounds(x)[1] - bounds(x)[0]).length for x in big) * 0.03))
    mend_links(xs)
    show_details(xs)
    if 1 < len(big) <= 60:
        hidden(big)
    grip = grip_of(xs)
    recs = recall([x for x in xs if x not in small])
    if len(xs) > 1 + len(small):
        boolean(xs[0], [x for x in xs[1:] if x not in small], 'UNION')
    if small:
        set_on(xs[0], small)
        recs += recall(small)
    memorize(xs[0], recs)
    for x in xs[1:]:
        if id(x) not in EATEN:
            EATEN[id(x)] = (x, *kept[id(x)])
        drop(x)
    xs[0].name = str(name).replace(' ', '_')[:50]
    PARTS.append(xs[0].name)
    remember_grip(xs[0], grip)
    return xs[0]


def offset(me, d):
    """Every point along its normal; the remesh after it cleans the folds."""
    n = len(me.vertices)
    co, no = np.empty(n * 3, 'f'), np.empty(n * 3, 'f')
    me.vertices.foreach_get('co', co)
    me.vertices.foreach_get('normal', no)
    me.vertices.foreach_set('co', co + no * d)
    me.update()


def remesh(o, voxel):
    m = o.modifiers.new('r', 'REMESH')
    m.mode = 'VOXEL'
    m.voxel_size = voxel
    m.adaptivity = 0
    bake(o)


def even_borders(o):
    """The line between two colours follows the little squares of the skin: single squares go, the steps become a line."""
    bm = bmesh.new()
    bm.from_mesh(o.data)
    for _ in range(3):
        new = {}
        for f in bm.faces:
            near = [g.material_index for e in f.edges for g in e.link_faces if g is not f]
            other = [m for m in near if m != f.material_index]
            if len(other) >= 3:
                new[f] = max(set(other), key=other.count)
        for f, m in new.items():
            f.material_index = m
    line = [e for e in bm.edges if len(e.link_faces) == 2 and e.link_faces[0].material_index != e.link_faces[1].material_index]
    ends = {}
    for e in line:
        a, b = e.verts
        ends.setdefault(a, []).append(b)
        ends.setdefault(b, []).append(a)
    for _ in range(8):
        goal = {v: v.co * 0.4 + (n[0].co + n[1].co) * 0.3 for v, n in ends.items() if len(n) == 2}
        for v, c in goal.items():
            v.co = c
    bm.to_mesh(o.data)
    bm.free()


def tree_of(o):
    o.data.calc_loop_triangles()
    return BVHTree.FromPolygons([v.co.copy() for v in o.data.vertices], [tuple(t.vertices) for t in o.data.loop_triangles])


def is_inside(p, tree):
    """Is this point in the solid? (The nearest face looks away from it.)"""
    c, n, _, _ = tree.find_nearest(p)
    return c is not None and (p - c).dot(n) < 0


def say(text):
    print('HM-NOTE ' + text)


def on_middle(box, width):
    """Does this part stand on the middle line (x = 0) of the figure? A horn, a nose, a back spike."""
    return abs(box[0].x + box[1].x) / 2 < max(0.05, width * 0.01)


def way_in_plane(p, tree):
    """The shortest way from p to the skin without leaving the middle line: (step, normal, distance) or None."""
    best = None
    for k in range(48):
        a = k * math.pi / 24
        d = Vector((0, math.cos(a), math.sin(a)))
        hit, n, _, far = tree.ray_cast(p, d)
        if hit is not None and (best is None or far < best[2]):
            best = (hit - p, n, far)
    return best


def points_to(o):
    """Where a pointed detail points (cone, spike, claw): from the thick end to the tip. None for a ball or a block."""
    faces = [(p.center.copy(), p.area) for p in o.data.polygons]
    area = sum(a for _, a in faces) or 1
    mid = sum((c * a for c, a in faces), Vector()) / area
    tip = max((v.co for v in o.data.vertices), key=lambda p: (p - mid).length)
    way = (tip - mid).normalized()
    along = [(v.co - mid).dot(way) for v in o.data.vertices]
    half = (min(along) + max(along)) / 2
    # A point has far less skin than its thick end.
    if sum(a for c, a in faces if (c - mid).dot(way) > half) > area * 0.36:
        return None
    return way


def attach(xs, near=None):
    """Parts that hang loose before a blend: each loose group goes to the nearest part and sinks into it.
    A part on the middle line stays there: a horn above the forehead goes down onto the head, never sideways onto an ear."""
    trees = [tree_of(x) for x in xs]
    group = list(range(len(xs)))

    def root(i):
        while group[i] != i:
            i = group[i]
        return i
    touch = lambda i, j: bool(trees[i].overlap(trees[j])) or is_inside(xs[i].data.vertices[0].co, trees[j]) or is_inside(xs[j].data.vertices[0].co, trees[i])
    boxes = [bounds(x) for x in xs]
    for i in range(len(xs)):
        for j in range(i):
            if root(i) != root(j) and all(boxes[i][0][k] <= boxes[j][1][k] and boxes[j][0][k] <= boxes[i][1][k] for k in range(3)) and touch(i, j):
                group[root(i)] = root(j)
    for _ in range(len(xs)):
        sets = {}
        for i in range(len(xs)):
            sets.setdefault(root(i), []).append(i)
        if len(sets) < 2:
            return
        weight = lambda s: sum((boxes[i][1] - boxes[i][0]).length for i in s)
        main = max(sets.values(), key=weight)
        rest = [s for s in sets.values() if s is not main]
        best = None
        lo = Vector([min(boxes[i][0][k] for i in main) for k in range(3)])
        hi = Vector([max(boxes[i][1][k] for i in main) for k in range(3)])
        for s in rest:
            if on_middle((Vector([min(boxes[i][0][k] for i in s) for k in range(3)]), Vector([max(boxes[i][1][k] for i in s) for k in range(3)])), hi.x - lo.x):
                for i in s:
                    vs = [v.co for v in xs[i].data.vertices]
                    ends = [min(vs, key=lambda p: p.z), max(vs, key=lambda p: p.z), min(vs, key=lambda p: p.y), max(vs, key=lambda p: p.y), (boxes[i][0] + boxes[i][1]) / 2]
                    for e in ends:
                        p = Vector((0, e.y, e.z))
                        for j in main:
                            w = way_in_plane(p, trees[j])
                            if w and (best is None or w[2] < best[0]):
                                best = (w[2], w[0], s, i, j)
                if best and best[2] is s:
                    continue
            for i in s:
                vs = list(xs[i].data.vertices)
                for v in vs[::max(1, len(vs) // 150)]:
                    for j in main:
                        c, n, _, d = trees[j].find_nearest(v.co, best[0] if best else 1e9)
                        if c is not None and (best is None or d < best[0]):
                            best = (d, c - v.co, s, i, j)
        d, step, s, i, j = best
        if near is not None and d <= 0.05:
            group[root(s[0])] = root(main[0])  # face to face: exact sizes stay
            continue
        if near is not None and d > near:
            say(f'{", ".join(xs[k].name for k in s[:4])} hangs loose, {d:.1f} mm from {xs[j].name}: let it start inside that part')
            return
        thin = min(boxes[i][1] - boxes[i][0])
        step = step + (step.normalized() if step.length > 1e-6 else Vector((0, 0, -1))) * max(0.4, min(thin * 0.45, 4))
        for k in s:
            place(xs[k], Matrix.Translation(step))
            trees[k], boxes[k] = tree_of(xs[k]), bounds(xs[k])
        if d > 0.3 or near is not None:
            say(f'{", ".join(xs[k].name for k in s[:4])} did not touch the model: moved {d:.0f} mm onto {xs[j].name}. Give a better place if that is wrong')
        group[root(s[0])] = root(main[0])


def pour(o, xs):
    """Puts the meshes of xs into o's mesh as they are, each with its own colours."""
    bm = bmesh.new()
    bm.from_mesh(o.data)
    for x in xs:
        me = x.data.copy()
        base = {}
        for i, m in enumerate(me.materials):
            k = next((k for k, y in enumerate(o.data.materials) if y == m), None)
            if k is None:
                o.data.materials.append(m)
                k = len(o.data.materials) - 1
            base[i] = k
        for f in me.polygons:
            f.material_index = base.get(f.material_index, 0)
        bm.from_mesh(me)
        bpy.data.meshes.remove(me)
    bm.to_mesh(o.data)
    bm.free()


def pile(xs):
    """Many meshes as one object: one boolean instead of one per part (16 teeth on a fine skin took minutes)."""
    o = bpy.data.objects.new('_pile', bpy.data.meshes.new('_pile'))
    bpy.context.scene.collection.objects.link(o)
    pour(o, xs)
    return o


def set_on(o, details):
    """Small hard things (eyes, teeth, claws, spikes) go on the finished skin as they are: never melted away, never hidden, never loose."""
    tree = tree_of(o)
    whole = bounds(o)
    placed = []
    for x in sorted(details, key=lambda x: -(bounds(x)[1] - bounds(x)[0]).length):
        # A nostril on a snout that is a detail itself stays on the snout: pulled to the body it ended up inside it.
        own = tree_of(x)
        carried = any(own.overlap(t) for t in placed)
        placed.append(own)
        if carried:
            continue
        lo, hi = bounds(x)
        c = (lo + hi) / 2
        middle = on_middle((lo, hi), whole[1].x - whole[0].x)
        inside = [is_inside(v.co, tree) for v in x.data.vertices]
        hit, n, _, d = tree.find_nearest(c)
        half = max(0.2, min(hi - lo) / 2)
        if all(inside):
            # A spike built inside the body comes out where it points (a back spike on the back, not on the chest).
            to = points_to(x)
            if to is not None and middle:
                to = Vector((0, to.y, to.z)).normalized()
            out = tree.ray_cast(c, to) if to is not None and to.length > 0.5 else (None,)
            if out[0] is not None:
                hit, d = out[0], out[3]
                place(x, Matrix.Translation(hit + to * max((v.co - c).dot(to) for v in x.data.vertices) * 0.3 - c))
                if not x.get('hm_quiet'):
                    say(f'{x.name} was hidden inside the model: moved {d:.0f} mm out, the way it points')
                continue
            w = way_in_plane(c, tree) if middle else None
            if w:
                hit, n, d = c + w[0], w[1], w[2]
            place(x, Matrix.Translation(hit + n * half * 0.35 - c))
            if not x.get('hm_quiet'):
                say(f'{x.name} was hidden inside the model: moved {d:.0f} mm to the surface')
        elif not any(inside):
            v = min((v.co for v in x.data.vertices), key=lambda p: tree.find_nearest(p)[3])
            hit, n, _, d = tree.find_nearest(v)
            w = way_in_plane(Vector((0, v.y, v.z)), tree) if middle else None
            if w:
                v = Vector((0, v.y, v.z))
                hit, n, d = v + w[0], w[1], w[2]
            place(x, Matrix.Translation(hit - v - n * half * 0.7))
            placed[-1] = tree_of(x)
            if d > 0.3 and not x.get('hm_quiet'):
                say(f'{x.name} did not touch the model: moved {d:.0f} mm onto it. Give a better place if that is wrong')
    pour(o, details)


# ---- R287: what can be seen, what hangs on a thread, what covers the eyes -------------------------------------------
# A small part (a star on a hat, a buckle) that lies in a bigger one is gone after a join or blend. So before each join the
# parts are measured against each other and put right where a small move does it; the parts' skin points are remembered on
# the result, and on the finished model code looks which of them can still be seen.

SHOW = 0.6  # mm a detail stands out of the others at least, to be seen in a print
LINK = 1.2  # mm: a thinner link breaks off
MEMO = {}  # number -> the remembered parts of an object: [{name, quiet, eye, size, gap, pts: [(point, normal)]}]
FAULTS = []  # what code measured and could not put right: {kind, part, text}
SUPPORT_NAMES = r'(^|_)(neck|core|inner|inside|fill|filler|spine|joint|pin|peg|rod|stem|connector|support)(_?\d+)?$'  # made to lie inside
BODY_NAMES = r'(^|_)(head|torso|body|neck|snout|arms?|hands?|shoulders?|legs?|foot|feet|brow|belly|chest|hips?|waist|thighs?|tail|eyes?|bump|base)(_?\d+)?$'  # the figure itself: never moved or tucked away as a detail
PAINTED = r'pupil|iris|glint|smile|mouth'  # a colour more than a shape


def base_name(o):
    return o.name.split('.')[0]


def fault(kind, part, text):
    if not any(f['kind'] == kind and f['part'] == part for f in FAULTS):
        FAULTS.append({'kind': kind, 'part': part, 'text': text})


def way_word(v):
    """A move in words: the side it mostly goes to."""
    i = max(range(3), key=lambda k: abs(v[k]))
    return (('to the right (+x)', 'to the left (-x)'), ('to the back (+y)', 'to the front (-y)'), ('up', 'down'))[i][0 if v[i] > 0 else 1]


def skin_points(o, n=90, zone=None):
    """About n points spread evenly over the skin, each with the way the skin looks there, and how far apart they are. zone = (low, high): only that box."""
    co, ix = triangles(o.data)
    if not len(ix):
        return [], 1.0
    t = co[ix].astype('d')
    if zone:
        a, b = np.array(tuple(zone[0])), np.array(tuple(zone[1]))
        t = t[((t.max(1) >= a) & (t.min(1) <= b)).all(1)]
        if not len(t):
            return [], 1.0
    c = np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0])
    size = np.linalg.norm(c, axis=1)
    total = float(size.sum()) / 2
    if total < 1e-12:
        return [], 1.0
    k = np.arange(n)
    at = np.searchsorted(np.cumsum(size), (k + 0.5) / n * size.sum()).clip(max=len(t) - 1)
    u, v = (k * 0.7548776662) % 1, (k * 0.5698402910) % 1
    over = u + v > 1
    u, v = np.where(over, 1 - u, u), np.where(over, 1 - v, v)
    p = t[at, 0] + u[:, None] * (t[at, 1] - t[at, 0]) + v[:, None] * (t[at, 2] - t[at, 0])
    nn = c[at] / np.maximum(size[at], 1e-20)[:, None]
    if zone:
        inside = ((p >= a) & (p <= b)).all(1)
        p, nn = p[inside], nn[inside]
    return [(Vector(x), Vector(y)) for x, y in zip(p.tolist(), nn.tolist())], math.sqrt(total / n)


def in_solid(p, tree):
    """Is this point in the material? Counts the skins on the way out, so shells that lie in each other are right too."""
    d = Vector((0.0137, 0.0071, 0.99988))
    n, q = 0, p
    for _ in range(64):
        hit, no, _, _ = tree.ray_cast(q, d)
        if hit is None:
            break
        n += 1 if no.dot(d) > 0 else -1
        q = hit + d * 1e-4
    return n > 0


def way_out(p, d, trees):
    """How far from p along d the last skin is (0: nothing in the way), and the place."""
    far, at = 0.0, None
    for tree in trees:
        q, gone = p, 0.0
        for _ in range(64):
            hit, _, _, s = tree.ray_cast(q, d)
            if hit is None:
                break
            gone += s + 1e-4
            q = hit + d * 1e-4
            if gone > far:
                far, at = gone, hit
    return far, at


def recall(xs):
    """What these parts remember: a composite its own parts, a plain part itself."""
    out = []
    for x in xs:
        own = MEMO.get(x.get('hm_memo'))
        if own:
            out += own
        elif not x.name.startswith('_') and not x.get('hm_groove'):
            lo, hi = bounds(x)
            pts, gap = skin_points(x, 70)
            co = [v.co for v in x.data.vertices]
            tips = [f(co, key=lambda c: c[i]).copy() for i in range(3) for f in (min, max)] if co else []
            name = base_name(x)
            out.append({'name': name, 'quiet': bool(x.get('hm_quiet')), 'eye': bool(re.search(EYE_NAMES, name.lower())), 'size': (hi - lo).length, 'gap': gap, 'pts': pts, 'tips': tips, 'color': hex_of(x)})
    return out


def hex_of(o):
    m = o.data.materials[0] if o.data.materials else None
    return '#%02x%02x%02x' % tuple(round(255 * max(0, min(1, c)) ** (1 / 2.2)) for c in m.diffuse_color[:3]) if m else None


def memorize(o, recs):
    MEMO[len(MEMO) + 1] = recs
    o['hm_memo'] = len(MEMO)


def carry_memo(o, m):
    """The remembered places go along when the part moves, turns or gets another size (a copy keeps its own)."""
    recs = MEMO.get(o.get('hm_memo'))
    if not recs or m == Matrix.Identity(4):
        return
    r = m.to_3x3()
    k = abs(r.determinant()) ** (1 / 3)
    turn_ = r.inverted().transposed()
    memorize(o, [{**q, 'size': q['size'] * k, 'gap': q['gap'] * k, 'pts': [(m @ p, (turn_ @ n).normalized()) for p, n in q['pts']], 'tips': [m @ p for p in q.get('tips', [])]} for q in recs])


def stands_out(x, trees):
    """The share of its skin outside the other parts, and how far it stands out of them."""
    pts, _ = skin_points(x)
    out = [p for p, _ in pts if not any(in_solid(p, t) for t in trees)]
    far = max((min(t.find_nearest(p)[3] for t in trees) for p in out), default=0.0)
    return len(out) / max(1, len(pts)), far


def show_details(xs):
    """Before a join: a small part that lies in a bigger one comes out along the skin until it can be seen; else it is said with its number."""
    if not 1 < len(xs) <= 60 or not OPTS.get('figure_script'):
        return
    trees, boxes = [tree_of(x) for x in xs], [bounds(x) for x in xs]
    lo, hi = all_bounds(xs)
    whole = (hi - lo).length
    size = [(b[1] - b[0]).length for b in boxes]
    meet = lambda i, j: all(boxes[i][0][k] <= boxes[j][1][k] and boxes[j][0][k] <= boxes[i][1][k] for k in range(3))
    for i, x in enumerate(xs):
        name = base_name(x)
        if name.startswith('_') or x.get('hm_quiet') or x.get('hm_groove') or size[i] > whole * 0.35 or re.search(SUPPORT_NAMES, name.lower()) or re.search(BODY_NAMES, name.lower()) or re.search(PAINTED, name.lower()):
            continue
        near = [j for j in range(len(xs)) if j != i and size[j] > size[i] * 1.1 and meet(i, j)]
        if not near:
            continue
        share, far = stands_out(x, [trees[j] for j in near])
        if share >= 0.2 and far >= SHOW:
            continue
        # A part that holds two others together (a neck) is meant to lie inside.
        touch = [j for j in range(len(xs)) if j != i and meet(i, j) and trees[i].overlap(trees[j])]
        if any(not (meet(j, k) and trees[j].overlap(trees[k])) for j in touch for k in touch if j < k):
            continue
        a, b = boxes[i]
        c = (a + b) / 2
        host = max(near, key=lambda j: (in_solid(c, trees[j]), -trees[j].find_nearest(c)[3]))
        hit, n, _, _ = trees[host].find_nearest(c)
        mid = (boxes[host][0] + boxes[host][1]) / 2
        wide = min(boxes[host][1].x - boxes[host][0].x, boxes[host][1].y - boxes[host][0].y) / 2
        if (on_middle((a, b), hi.x - lo.x) and abs(n.x) > 0.2) or (in_solid(c, trees[host]) and math.hypot(c.x - mid.x, c.y - mid.y) < wide * 0.12):
            # A clasp or badge on the middle line stays there: it comes out in front (or at the back, when it was made there).
            d = Vector((0, 1 if c.y > mid.y + wide * 0.12 else -1, 0))
            ends = [(*way_out(c, d, [trees[j]]), j) for j in near]
            far_, at, j = max((e for e in ends if e[1] is not None), key=lambda e: e[0], default=(0, None, host))
            if at is not None:
                skin = trees[j].find_nearest(at)[1]
                host, hit, n = j, at, Vector((0, skin.y, skin.z)) if skin.y * d.y > 0.2 else d
        n = n.normalized()
        along = [(v.co - c).dot(n) for v in x.data.vertices]
        thick, top = max(along) - min(along), max(along)
        deep = (hit - c).dot(n) - top  # above 0: its front lies this far under the skin
        done = Vector((0, 0, 0))
        fixed = False
        stick = max(SHOW * 1.3, thick * 0.6)
        while stick <= thick * 0.9 + 1e-6:
            step = hit + n * (stick - top) - c - done
            place(x, Matrix.Translation(step))
            done += step
            trees[i] = tree_of(x)
            share, far = stands_out(x, [trees[j] for j in near])
            if not trees[i].overlap(trees[host]):
                break
            if share >= 0.2 and far >= SHOW:
                fixed = True
                break
            stick += 0.3
        was = f'lay {deep:.1f} mm inside {base_name(xs[host])}' if deep > 0.05 else f'stood only {max(0, -deep):.1f} mm out of {base_name(xs[host])}'
        if fixed and done.length <= max(4, whole * 0.2):
            boxes[i] = bounds(x)
            TREES.clear()
            say(f'{name} {was}: code moved it {done.length:.1f} mm {way_word(done)}, so it can be seen')
            continue
        place(x, Matrix.Translation(-done))
        trees[i] = tree_of(x)
        fault('hidden', name, f'{name} {was}' + (f' and is only {thick:.1f} mm thick: make it at least 1.5 mm thick' if thick < SHOW * 1.45 else f': move it {max(0, deep) + 1:.1f} mm {way_word(n)}'))


def spread(pts):
    """The size of a cloud of points along its three own directions, largest first."""
    q = np.array([tuple(p) for p in pts])
    q = q - q.mean(0)
    _, axes = np.linalg.eigh(q.T @ q)
    along = q @ axes
    return sorted((along.max(0) - along.min(0)).tolist(), reverse=True)


def link_width(x, y, tx, ty):
    """How thick the place is where two parts hold together (0: hardly touching), or None when they do not touch."""
    (a, b), (c, d) = bounds(x), bounds(y)
    zone = Vector([max(a[k], c[k]) - 0.2 for k in range(3)]), Vector([min(b[k], d[k]) + 0.2 for k in range(3)])
    if any(zone[1][k] <= zone[0][k] for k in range(3)):
        return None
    pts = []
    for o, tree in ((x, ty), (y, tx)):
        pts += [p for p, _ in skin_points(o, 160, zone)[0] if in_solid(p, tree) or tree.find_nearest(p, 0.12)[0] is not None]
    if not tx.overlap(ty) and not pts:
        return None
    return spread(pts)[1] if len(pts) > 3 else 0.0


def mend_links(xs):
    """Before a join: parts that hold on by a hair (a ring on a tiny pin) go against their neighbour when that is a small move; else it is said with its number."""
    if not 1 < len(xs) <= 60 or not OPTS.get('figure_script'):
        return
    trees = [tree_of(x) for x in xs]
    group = list(range(len(xs)))

    def root(i):
        while group[i] != i:
            i = group[i]
        return i
    thin = {}
    for i in range(len(xs)):
        for j in range(i):
            if xs[i].get('hm_quiet') and xs[j].get('hm_quiet'):
                group[root(i)] = root(j)  # a creature()'s own parts fit
                continue
            w = link_width(xs[i], xs[j], trees[i], trees[j])
            if w is None:
                continue
            if w >= LINK:
                group[root(i)] = root(j)
            else:
                thin[i, j] = w
    sets = {}
    for i in range(len(xs)):
        sets.setdefault(root(i), []).append(i)
    lo, hi = all_bounds(xs)
    cap = max(6, (hi - lo).length * 0.06)
    big = lambda s: sum((bounds(xs[i])[1] - bounds(xs[i])[0]).length for i in s)
    main = max(sets.values(), key=big)
    for s in sorted((s for s in sets.values() if s is not main), key=big, reverse=True):
        links = [w for (i, j), w in thin.items() if (i in s) != (j in s)]
        hair = spread([p for i in s for p, _ in skin_points(xs[i], 60)[0]] or [Vector((0, 0, 0))])[1] < LINK
        if not links or hair or any(xs[i].get('hm_quiet') for i in s):
            continue
        best = None
        for i in s:
            for p, _ in skin_points(xs[i], 150)[0]:
                for j in main:
                    c, n, _, d = trees[j].find_nearest(p)
                    if c is not None and (best is None or d < best[0]):
                        best = (d, p, c, n, i, j)
        if best is None:
            continue
        d, p, c, n, i, j = best
        way = (c - p).normalized() if d > 0.05 and not in_solid(p, trees[j]) else -n
        names, host = ', '.join(dict.fromkeys(base_name(xs[k]) for k in s[:3])), base_name(xs[j])
        w = max(links)
        go, done, fixed = (d if d > 0.05 else 0.0) + 0.6, Vector((0, 0, 0)), False
        while go <= cap and OPTS.get('living'):
            for k in s:
                place(xs[k], Matrix.Translation(way * go - done))
                trees[k] = tree_of(xs[k])
            done = way * go
            if (link_width(xs[i], xs[j], trees[i], trees[j]) or 0) >= LINK:
                fixed = True
                break
            go += 0.5
        if fixed:
            TREES.clear()
            main += s
            say(f'{names} hung on a link of only {w:.1f} mm: code moved it {done.length:.1f} mm {way_word(done)}, against {host}')
            continue
        for k in s:
            place(xs[k], Matrix.Translation(-done))
            trees[k] = tree_of(xs[k])
        fault('link', names, f'{names} hangs on a link only {w:.1f} mm thick and breaks off: move it {d + 1:.1f} mm {way_word(way)} so it sinks into {host}, or make the link at least {LINK} mm thick')


def covered(pts, trees, size, own=None):
    """Seen straight from the front: the share of these eye points that something hangs in front of, how far that has to go up, and a place on it. own(place): that is the eye or the face itself; what lies in the face does not count."""
    front = Vector((0, -1, 0))
    look = [p for p, n in pts if n.y < -0.3]
    ends = [(p, way_out(p + front * size * 0.12, front, trees)[1]) for p in look]
    if own:
        ends = [(p, at) for p, at in ends if at is None or not own(at)]
        look = [p for p, _ in ends]
    bad = [(p, at) for p, at in ends if at is not None]
    if not bad:
        return 0.0, 0.0, None
    return len(bad) / len(look), max(p.z for p in look) - min(p.z for p, _ in bad) + 0.3, bad[0][1]


def tuck(main, hat_, low):
    """A horn or spike of the figure that comes through a hat goes back into it: its skin is drawn in, so the shape stays closed."""
    trees = [tree_of(x) for x in hat_]
    a, b = all_bounds(hat_)
    recs = MEMO.get(main.get('hm_memo')) or []
    inside = lambda p: any(in_solid(p, t) for t in trees)
    over = lambda p: p.z > low + 0.3 and a.x <= p.x <= b.x and a.y <= p.y <= b.y
    gone = []
    for q in recs:
        if q['eye'] or re.search(BODY_NAMES, q['name'].lower()):
            continue
        out = [p for p, _ in q['pts'] if over(p) and not inside(p)]
        if out and any(inside(p) for p, _ in q['pts']):
            gone.append((q, out))
    if not gone:
        return
    for v in main.data.vertices:
        p = v.co.copy()
        if not over(p) or not any((p - o).length < q['gap'] * 1.6 for q, out in gone for o in out) or inside(p):
            continue
        c, n, _, _ = min((t.find_nearest(p) for t in trees), key=lambda h: h[3])
        v.co = c - n * 0.6 if inside(c - n * 0.6) else c - n * 0.1
    main.data.update()
    TREES.clear()
    memorize(main, [q for q in recs if not any(q is g for g, _ in gone)])
    names, on_ = ', '.join(dict.fromkeys(g['name'] for g, _ in gone)), base_name(hat_[0])
    say(f'{names} came through {on_}: code took away what stuck out. To keep it, put it ON {on_} with on()')


def inspect(objs):
    """On the finished model, in print size: which named parts can be seen (and from the front), which are gone, and whether the eyes are free."""
    if not OPTS.get('figure_script'):
        return []
    trees = [tree_of(o) for o in objs]
    # A limb cut off for a joint remembers the whole figure too: the same part counts once.
    once = lambda q: (q['name'], *(round(v, 1) for v in q['pts'][0][0]))
    recs = list({once(q): q for o in objs for q in MEMO.get(o.get('hm_memo')) or [] if q['pts']}.values())[:160]
    if not recs:
        return []
    lo, hi = all_bounds(objs)
    whole = (hi - lo).length
    cloud = np.array([tuple(p) for q in recs for p, _ in q['pts']])
    looks = np.array([tuple(n) for q in recs for _, n in q['pts']])
    owner = [i for i, q in enumerate(recs) for _ in q['pts']]

    def near(at, but=None):
        """Whose skin this place is on: a remembered point near it, with the place in the plane of its skin (the points are too far apart for only the nearest)."""
        to = cloud - np.array(tuple(at))
        far = np.abs((to * looks).sum(1)) + 0.3 * np.linalg.norm(to, axis=1)
        if but is not None:
            far[[i for i, k in enumerate(owner) if recs[k] is but]] = 1e18
        return recs[owner[int(far.argmin())]]
    free = lambda p, d: all(t.ray_cast(p, d)[0] is None for t in trees)
    shown, where, made = {}, {}, {}
    for q in recs:
        for p in q.get('tips') or [p for p, _ in q['pts']]:
            a, b = where.setdefault(q['name'], (list(p), list(p)))
            for i in range(3):
                a[i], b[i] = min(a[i], p[i]), max(b[i], p[i])
        seen = front = 0
        for p, n in q['pts']:
            s = p + n * 0.25
            side = n.orthogonal().normalized()
            ways = [n] + [(n + k).normalized() for k in (side, -side, n.cross(side), -n.cross(side))]
            seen += any(free(s, d) for d in ways)
            front += n.y < 0.1 and any(free(s, Vector(d)) for d in ((0, -1, 0), (0.45, -0.89, 0), (-0.45, -0.89, 0)))
        many = len(q['pts'])
        was = shown.get(q['name'], (0, 0))
        shown[q['name']] = (max(was[0], seen / many), max(was[1], front / many))
        m = made.setdefault(q['name'], {'n': 0, 'long': 0, 'color': q.get('color')})
        m['n'] += seen / many >= 0.12
        m['long'] = max(m['long'], round(q['size'], 1))
        if q['quiet'] or q['eye'] or seen / many >= 0.12 or q['size'] > whole * 0.35 or re.search(SUPPORT_NAMES, q['name'].lower()) or re.search(BODY_NAMES, q['name'].lower()) or re.search(PAINTED, q['name'].lower()):
            continue
        some = [p for p, _ in q['pts'][::7]]
        # Cut away on purpose is not hidden: then its old skin lies nowhere on or in the model.
        if all(min(t.find_nearest(p)[3] for t in trees) > 1 and not any(in_solid(p, t) for t in trees) for p in some):
            continue
        ends = [(*way_out(p + n * 0.05, n, trees), n) for p, n in q['pts']]
        deep, at, n = min((e for e in ends if e[1] is not None), key=lambda e: e[0], default=(0, None, None))
        if at is not None:
            fault('hidden', q['name'], f'{q["name"]} cannot be seen: it lies {deep:.1f} mm inside {near(at, q)["name"]}: move it {deep + 1:.1f} mm {way_word(n)}')
    worst = None
    for q in recs:
        if q['eye']:
            share, up, at = covered(q['pts'], trees, q['size'], lambda c: (lambda k: k['eye'] or k['quiet'] or re.search(BODY_NAMES, k['name'].lower()))(near(c)))
            if share > 0.2 and (worst is None or share > worst[0]):
                worst = (share, up, near(at)['name'])
    if worst:
        fault('eyes', 'eyes', f'seen from the front {worst[2]} covers {worst[0]:.0%} of the eyes: lift {worst[2]} {worst[1]:.1f} mm, or make it smaller')
    return [{'name': k, 'any': round(a, 2), 'front': round(f, 2), 'min': [round(v, 2) for v in where[k][0]], 'max': [round(v, 2) for v in where[k][1]], **made[k]} for k, (a, f) in shown.items()]


def tidy(o):
    """weld(), but never when that ties two closed shells together at a shared edge (then neither is closed any more)."""
    before = open_edges(o.data)
    kept = o.data.copy()
    weld(o)
    if open_edges(o.data) > before:
        o.data, kept = kept, o.data
    bpy.data.meshes.remove(kept)


def coloured_tree(x):
    tree = tree_of(x)
    return tree, [t.material_index for t in x.data.loop_triangles], [m for m in x.data.materials] or [material(None)]


def recolour(o, trees):
    """Every face of a new skin gets the colour of the nearest old one. trees: coloured_tree() of the old parts."""
    me = o.data
    mats, index = [], {}
    me.materials.clear()
    polys = np.empty(len(me.polygons) * 3, 'f')
    me.polygons.foreach_get('center', polys)
    idx = np.zeros(len(me.polygons), 'i')
    for i, c in enumerate(polys.reshape(-1, 3)):
        c = Vector(c.tolist())
        best, bm_ = 1e18, None
        for tree, mi, ml in trees:
            hit = tree.find_nearest(c, best if best < 1e17 else 1e9)
            if hit[0] is not None and hit[3] < best:
                best, bm_ = hit[3], ml[min(mi[hit[2]], len(ml) - 1)]
        bm_ = bm_ or material(None)
        if bm_.name not in index:
            index[bm_.name] = len(mats)
            mats.append(bm_)
        idx[i] = index[bm_.name]
    for m in mats:
        me.materials.append(m)
    me.polygons.foreach_set('material_index', idx)


def broken_at(o):
    """Where a skin is open: (how many edges, the nearest named part, a place), or None when it is closed."""
    me = o.data
    n = np.empty(len(me.loops), 'i')
    me.loops.foreach_get('edge_index', n)
    bad = np.nonzero(np.bincount(n, minlength=len(me.edges)) != 2)[0].tolist()
    if not bad:
        return None
    a, b = me.edges[bad[0]].vertices
    at = (me.vertices[a].co + me.vertices[b].co) / 2
    recs = [q for q in MEMO.get(o.get('hm_memo')) or [] if q['pts']]
    name = min(((min((p - at).length for p, _ in q['pts']) / max(q['gap'], 1e-6), q['name']) for q in recs), default=(0, base_name(o)))[1]
    return len(bad), name, at


def heal(o, height):
    """A part that is still open after filling its holes: only its open shells get a new closed skin (as print_ready.py does with a whole model); the others keep every detail."""
    first = broken_at(o)
    if not first:
        return
    count, name, at = first
    g, n = loose_groups(o)
    kept, shells, sheet = o.data.copy(), [], False
    voxel = min(0.5, max(0.12, height / 600))
    for k in range(n):
        x = bpy.data.objects.new('_shell', kept.copy())
        bpy.context.scene.collection.objects.link(x)
        bm = bmesh.new()
        bm.from_mesh(x.data)
        bm.verts.ensure_lookup_table()
        bmesh.ops.delete(bm, geom=[v for v in bm.verts if g[v.index] != k], context='VERTS')
        bm.to_mesh(x.data)
        bm.free()
        if open_edges(x.data):
            old = coloured_tree(x)
            a, b = bounds(x)
            remesh(x, voxel)
            c, d = bounds(x)
            if not len(x.data.polygons) or (d - c).length < (b - a).length * 0.9:
                # A loose sheet without thickness has no inside: a crumb goes, a large one is said.
                bpy.data.objects.remove(x)
                sheet = sheet or (b - a).length >= height * 0.05
                continue
            recolour(x, [old])
        shells.append(x)
    if shells and not sheet:
        bm = bmesh.new()
        bm.to_mesh(o.data)
        bm.free()
        pour(o, shells)
        soften(o, 50)
    for x in shells:
        bpy.data.objects.remove(x)
    if not shells or sheet or open_edges(o.data):
        o.data = kept
        fault('open', name, f'the skin is not closed: {count} open edges, the first at ({at.x:.0f}, {at.y:.0f}, {at.z:.0f}) near {name}: build {name} in another way (a closed shape that sinks into its neighbour, no cut that leaves a paper-thin rest)')
    else:
        say(f'{base_name(o)} was not closed near {name}: code closed it')


def wanted(parts):
    """The parts of a blend or join, once each. eye = left; eye = right; blend(eye, eye): the left one is meant too."""
    xs = [x for x in flat_list(parts) if not (isinstance(x, bpy.types.Object) and x.get('hm_held'))]
    out = list(dict.fromkeys(xs))
    base = lambda o: o.name.split('.')[0]
    twice = {base(x) for x in xs if isinstance(x, bpy.types.Object) and xs.count(x) > 1}
    for n in list(PARTS):
        o = bpy.data.objects.get(n)
        if o and o not in out and base(o) in twice:
            out.append(o)
    twins(out)
    if len(out) > 1:
        face_front(out)
    return out


def blend(name, *parts, soft=None, detail=1.0):
    """One smooth skin over all parts (animals, figures, organic things): soft = how round the seams get, in mm."""
    held = loose_already(name, parts)
    if held:
        return held[0]
    xs = [bake(p) for p in wanted(parts)]
    if not xs:
        raise ModelError('blend(name, part, part, …) needs parts')
    lift_along(xs)
    # A mouth line is cut into the finished skin: melted in, it was gone.
    grooves = [x for x in xs if x.get('hm_groove')]
    xs = [x for x in xs if x not in grooves] or xs
    ends = [bounds(x) for x in xs]
    whole = Vector([max(b[1][i] for b in ends) - min(b[0][i] for b in ends) for i in range(3)]).length
    small = [x for x, b in zip(xs, ends) if max(b[1] - b[0]) < whole * 0.1]
    if len(small) < len(xs):
        xs = [x for x in xs if x not in small]
    else:
        small = []
    if len(xs) > 1:
        attach(xs)
    mend_links(xs + small)
    show_details(xs + small)
    grip = grip_of(xs + small)
    recs = recall(xs)
    ground = min(b[0].z for b in ends)
    for x in xs:
        round_ends(x, ground, whole)
    box_ = [bounds(x) for x in xs]
    lo = Vector([min(b[0][i] for b in box_) for i in range(3)])
    hi = Vector([max(b[1][i] for b in box_) for i in range(3)])
    size = (hi - lo).length
    thin = min(min(b[1][i] - b[0][i] for i in range(3)) for b in box_)
    voxel = max(size / 420, min(size / 170, max(thin / 5, size / 420))) / max(0.4, min(2.5, num(detail, 'detail')))
    soft = size * 0.012 if soft is None else max(0, num(soft, 'soft'))
    # Which part (and which of its colours) is nearest, for the colours of the new skin.
    trees = [coloured_tree(x) for x in xs]
    bm = bmesh.new()
    for x in xs:
        bm.from_mesh(x.data)
    me = bpy.data.meshes.new(str(name))
    bm.to_mesh(me)
    bm.free()
    o = link(me, name)
    remesh(o, voxel)
    if soft > voxel * 0.5:
        # Closing: out by "soft", one skin, and back in: the seams get round, thin parts keep their thickness.
        steps = max(1, min(6, math.ceil(soft / (voxel * 1.5))))
        for sign in (1, -1):
            for _ in range(steps):
                offset(o.data, sign * soft / steps)
                remesh(o, voxel)
    s = o.modifiers.new('s', 'SMOOTH')
    s.factor = 0.5
    s.iterations = 5
    bake(o)
    recolour(o, trees)
    me = o.data
    even_borders(o)
    if grooves:
        boolean(o, grooves, 'DIFFERENCE')
        for x in grooves:
            drop(x)
        me = o.data
    if small:
        set_on(o, small)
        recs += recall(small)
    memorize(o, recs)
    me.shade_smooth()
    me.set_sharp_from_angle(angle=math.radians(50))
    me.update()
    used = {x.name for x in xs + small}
    for x in xs + small:
        drop(x)
    o.name = str(name).replace(' ', '_')[:50]
    PARTS.append(o.name)
    remember_grip(o, grip)
    exact_height(o, used)
    return o


def height_step(low, high, asked):
    """How much to scale and to lift (after the scaling) so that it stands on z = 0 and is as high as asked."""
    k = asked / max(1e-6, high - low)
    # Something made on purpose far under the ground stays there.
    return k, -low * k if abs(low) < asked * 0.05 else 0.0


def exact_height(o, used):
    """R319: melting parts together takes the tips off and horns stand above the head: the finished skin of a creature() gets
    the asked height from the ground to its highest point (as the size check measures it), before a joint is cut into it."""
    who = [k for k, names in BODIES.items() if k in FIGS and used & set(names)]
    if len(who) != 1 or MOVES:
        return
    fig = FIGS[who[0]]
    lo, hi = bounds(o)
    k, up = height_step(lo.z, hi.z, (OPTS.get('fit') or {}).get('height') or fig['height'])
    if abs(k - 1) < 1e-4 and abs(up) < 0.01:
        return
    m = Matrix.Translation((0, 0, up)) @ Matrix.Scale(k, 4)
    place(o, m)
    TREES.clear()
    # What hats, capes, eyes and joints read about this figure goes along.
    at = lambda v: m @ Vector(v)
    JOINTS[who[0]] = [(n, parent, at(a), at(b), t * k) for n, parent, a, b, t in JOINTS[who[0]]]
    hc, hw, hd, r = SKULLS[who[0]]
    SKULLS[who[0]] = (at(hc), hw * k, hd * k, r * k)
    hc, hw, hd = fig['head']
    fig.update(height=fig['height'] * k, head=(at(hc), hw * k, hd * k), top=fig['top'] * k + up, shoulder_out=fig['shoulder_out'] * k,
               torso=[(z * k + up, *(v * k for v in rest)) for z, *rest in fig['torso']])
    if 'tail_tip' in vars(fig['body']):
        fig['body'].tail_tip = P(at(fig['body'].tail_tip))


def color(part, c, roughness=0.55, metallic=0.0):
    o = obj(part)
    o.data.materials.clear()
    o.data.materials.append(material(rgb(c), num(roughness, 'roughness'), num(metallic, 'metallic')))
    if o.type == 'MESH':
        o.data.polygons.foreach_set('material_index', np.zeros(len(o.data.polygons), 'i'))
    return o


def paint(part, c, at, r):
    """Colours the surface inside a ball: at = its middle, r = a radius or (rx, ry, rz)."""
    o = bake(obj(part))
    p = vec(at, 'at')
    r = Vector((r, r, r)) if isinstance(r, (int, float)) else vec(r, 'r')
    m = material(rgb(c))
    me = o.data
    i = next((k for k, x in enumerate(me.materials) if x == m), None)
    if i is None:
        me.materials.append(m)
        i = len(me.materials) - 1
    n = 0
    for f in me.polygons:
        d = f.center - p
        if (d.x / r.x) ** 2 + (d.y / r.y) ** 2 + (d.z / r.z) ** 2 <= 1:
            f.material_index = i
            n += 1
    if not n:
        print(f'HM-NOTE paint: nothing of {o.name} is inside that ball')
    return o


def hollow(part, wall, open_top=True):
    o = bake(obj(part))
    w = num(wall, 'wall')
    lo, hi = bounds(o)
    if w <= 0 or w * 2 >= min(hi - lo):
        raise ModelError(f'hollow: the wall of {w} mm does not fit in this part')
    n = copy(o, '_inside')
    m = n.modifiers.new('s', 'SOLIDIFY')
    m.thickness = w
    m.offset = -1
    m.use_even_offset = True
    m.use_rim = False
    bake(n)
    # Only the inner skin stays: it is the second half of the solidified faces.
    bm = bmesh.new()
    bm.from_mesh(n.data)
    bm.faces.ensure_lookup_table()
    half = len(bm.faces) // 2
    bmesh.ops.delete(bm, geom=bm.faces[:half], context='FACES')
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(n.data)
    bm.free()
    if open_top:
        # The top of the inside goes up through the top of the part.
        a, b = bounds(n)
        for v in n.data.vertices:
            if v.co.z > b.z - max(0.05, (b.z - a.z) * 0.02):
                v.co.z = hi.z + 1
        n.data.update()
    return cut(o, n)


def keep_solid(part, *_, **__):
    """What hollow() becomes when the user wants the model solid."""
    return obj(part)


def round_edges(part, r=1.0, angle=40):
    o = bake(obj(part))
    m = o.modifiers.new('b', 'BEVEL')
    m.width = num(r, 'r')
    m.segments = 4
    m.limit_method = 'ANGLE'
    m.angle_limit = math.radians(num(angle, 'angle'))
    m.use_clamp_overlap = True
    m.harden_normals = False
    before = o.data.copy()
    bake(o)
    weld(o, 1e-4)
    if open_edges(o.data) and not open_edges(before):
        o.data = before
        print(f'HM-NOTE round_edges: {o.name} could not be rounded cleanly, its edges stayed sharp')
    soften(o)
    return o


def ring_of(part, n, around=(0, 0, 0), axis='z'):
    """n copies in a circle around a point (the part itself is the first)."""
    o = bake(obj(part))
    n = int(num(n, 'n'))
    if not 2 <= n <= 200:
        raise ModelError('ring_of: 2 to 200 copies')
    out = [o]
    for i in range(1, n):
        c = copy(o, f'{o.name}_{i + 1}')
        t = [0, 0, 0]
        t[{'x': 0, 'y': 1, 'z': 2}[axis]] = 360 * i / n
        out.append(turned(c, t, around))
    return out


def row_of(part, n, step):
    o = bake(obj(part))
    s = vec(step, 'step')
    out = [o]
    for i in range(1, int(num(n, 'n'))):
        out.append(move(copy(o, f'{o.name}_{i + 1}'), s * i))
    return out


def earlier():
    """The version this one changes, as one part (in mm), when there is a file of it."""
    p = OPTS['earlier']
    if not p:
        raise ModelError('earlier() has nothing: there is no earlier version in this chat')
    old = set(bpy.data.objects)
    if p.endswith('.glb'):
        bpy.ops.import_scene.gltf(filepath=p)
    else:
        bpy.ops.wm.stl_import(filepath=p)
    new = [o for o in bpy.data.objects if o not in old]
    ms = [bake(o) for o in new if o.type == 'MESH']
    for o in new:
        if o not in ms:
            bpy.data.objects.remove(o)
    if not ms:
        raise ModelError('the earlier version has no shape in its file')
    bm = bmesh.new()
    me = bpy.data.meshes.new('earlier')
    for o in ms:
        base = len(me.materials)
        for m in o.data.materials:
            me.materials.append(m)
        for f in o.data.polygons:
            f.material_index += base
        bm.from_mesh(o.data)
        bpy.data.objects.remove(o)
    bm.to_mesh(me)
    bm.free()
    if p.endswith('.glb'):
        me.transform(Matrix.Scale(1000, 4))
    o = bpy.data.objects.new('earlier', me)
    bpy.context.scene.collection.objects.link(o)
    if not me.materials:
        me.materials.append(material(None))
    # A GLB keeps its own scale (a picture model is metres of nothing in particular): the asked size wins.
    if OPTS.get('earlierHeight'):
        lo, hi = bounds(o)
        k = OPTS['earlierHeight'] / max(1e-6, hi.z - lo.z)
        me.transform(Matrix.Scale(k, 4))
    weld(o, 1e-3)
    PARTS.append(o.name)
    lo, hi = bounds(o)
    say(f'earlier() measured, width x depth per slice of its height from the ground up: {profile_words(profile_of([o]), hi.z - lo.z)}')
    return o


# ---- R201: a 3D file the user put in the chat ----------------------------------------------------------------------

def face_colours(o):
    """One plain (linear) colour per face: from its texture, its painted colours or its material. True when it had a texture."""
    me = o.data
    n = len(me.polygons)
    out = np.tile(np.array(DEFAULT_COLOUR, 'f'), (n, 1))
    slot = np.empty(n, 'i')
    me.polygons.foreach_get('material_index', slot)
    start, total = np.empty(n, 'i'), np.empty(n, 'i')
    me.polygons.foreach_get('loop_start', start)
    me.polygons.foreach_get('loop_total', total)
    mean = lambda v: np.add.reduceat(v, start, axis=0) / total[:, None] if n else v
    textured = False
    painted = None
    ca = me.color_attributes.active_color if len(me.color_attributes) else None
    if ca is not None:
        v = np.empty(len(ca.data) * 4, 'f')
        ca.data.foreach_get('color', v)
        v = v.reshape(-1, 4)[:, :3]
        if ca.domain == 'POINT':
            ix = np.empty(len(me.loops), 'i')
            me.loops.foreach_get('vertex_index', ix)
            v = v[ix]
        painted = mean(v)
    uv = None
    if me.uv_layers.active:
        uv = np.empty(len(me.loops) * 2, 'f')
        me.uv_layers.active.uv.foreach_get('vector', uv)
        uv = mean(uv.reshape(-1, 2))
    for i in range(max(1, len(me.materials))):
        m = me.materials[i] if i < len(me.materials) else None
        here = slot == i
        if not here.any():
            continue
        img, base = None, None
        if m and m.use_nodes and m.node_tree:
            b = next((x for x in m.node_tree.nodes if x.type == 'BSDF_PRINCIPLED'), None)
            sock = b.inputs['Base Color'] if b else None
            seen, queue = set(), [l.from_node for l in sock.links] if sock else [x for x in m.node_tree.nodes if x.type == 'TEX_IMAGE']
            while queue and img is None:
                x = queue.pop(0)
                if x in seen:
                    continue
                seen.add(x)
                if x.type == 'TEX_IMAGE' and x.image and x.image.size[0]:
                    img = x.image
                queue += [l.from_node for s in x.inputs for l in s.links]
            if sock and not sock.links:
                base = tuple(sock.default_value)[:3]
        elif m:
            base = tuple(m.diffuse_color)[:3]
        if img is not None and uv is not None:
            w, h = img.size
            px = np.empty(w * h * img.channels, 'f')
            img.pixels.foreach_get(px)
            px = px.reshape(h, w, img.channels)
            q = uv[here] % 1.0
            c = px[np.minimum((q[:, 1] * h).astype('i'), h - 1), np.minimum((q[:, 0] * w).astype('i'), w - 1)]
            c = c[:, :3] if img.channels >= 3 else np.repeat(c[:, :1], 3, 1)
            out[here] = np.clip(c, 0, 1) ** 2.2
            textured = True
        elif painted is not None:
            out[here] = painted[here]
        elif base is not None:
            out[here] = base
    return out, textured


def plain_colours(o, col, most=14):
    """The faces get at most so many plain colours, so cutting, blending and printing keep them."""
    area = np.empty(len(o.data.polygons), 'f')
    o.data.polygons.foreach_get('area', area)
    c = np.clip(col, 0, 1) ** (1 / 2.2)
    kinds = np.unique((c * 63).astype('i'), axis=0)
    if len(kinds) <= most:
        mid = kinds / 63
    else:
        # Farthest colours first, so a small red eye keeps its own colour next to a large body.
        rs = np.random.RandomState(1)
        s = c[rs.choice(len(c), min(6000, len(c)), replace=False)]
        mid = s[:1]
        for _ in range(most - 1):
            d = ((s[:, None] - mid[None]) ** 2).sum(2).min(1)
            mid = np.vstack([mid, s[d.argmax()]])
        for _ in range(12):
            k = ((s[:, None] - mid[None]) ** 2).sum(2).argmin(1)
            mid = np.array([s[k == i].mean(0) if (k == i).any() else mid[i] for i in range(len(mid))])
    near = np.concatenate([((c[i:i + 20000, None] - mid[None]) ** 2).sum(2).argmin(1) for i in range(0, len(c), 20000)])
    share = np.bincount(near, area, len(mid)) / max(1e-9, area.sum())
    order = [i for i in np.argsort(-share) if share[i] > 0]
    o.data.materials.clear()
    at = {}
    for i in order:
        o.data.materials.append(material(tuple(float(x) for x in mid[i] ** 2.2)))
        at[i] = len(o.data.materials) - 1
    o.data.polygons.foreach_set('material_index', np.array([at.get(i, 0) for i in range(len(mid))], 'i')[near])
    return ', '.join('#%02x%02x%02x %d%%' % (*[int(round(x * 255)) for x in mid[i]], round(share[i] * 100)) for i in order[:8])


def loose_groups(o):
    """The number of the loose piece every vertex is in, and how many pieces there are."""
    n = len(o.data.vertices)
    e = np.empty(len(o.data.edges) * 2, 'i')
    o.data.edges.foreach_get('vertices', e)
    e = e.reshape(-1, 2)
    g = np.arange(n)
    while len(e):
        low = np.minimum(g[e[:, 0]], g[e[:, 1]])
        new = g.copy()
        np.minimum.at(new, e[:, 0], low)
        np.minimum.at(new, e[:, 1], low)
        new = new[new]
        if (new == g).all():
            break
        g = new
    _, g = np.unique(g, return_inverse=True)
    return g, int(g.max()) + 1 if n else 0


def read_3mf(path):
    """The shapes of a .3mf (a zip with an XML list of points and triangles), in mm. Nothing in it is run."""
    import xml.etree.ElementTree as ET
    scale = {'micron': 0.001, 'millimeter': 1, 'centimeter': 10, 'inch': 25.4, 'foot': 304.8, 'meter': 1000}
    left = [1_500_000]
    with zipfile.ZipFile(path) as z:
        docs = {}
        for i in z.infolist():
            if not i.filename.lower().endswith('.model') or len(docs) >= 50:
                continue
            if i.file_size > 400_000_000:
                raise ModelError('open_file: this .3mf is too big inside')
            with z.open(i) as f:
                raw = f.read(400_000_001)
            if len(raw) > 400_000_000 or b'<!DOCTYPE' in raw or b'<!ENTITY' in raw:
                raise ModelError('open_file: this .3mf cannot be read safely')
            docs['/' + i.filename.lstrip('/')] = ET.fromstring(raw)
    tag = lambda e: e.tag.rsplit('}', 1)[-1]
    kids = lambda e, t: [x for x in e if tag(x) == t]
    objs = {(d, o.get('id')): o for d, root in docs.items() for r in kids(root, 'resources') for o in kids(r, 'object')}

    def mat(s):
        v = [float(x) for x in (s or '').split()]
        return Matrix(((v[0], v[3], v[6], v[9]), (v[1], v[4], v[7], v[10]), (v[2], v[5], v[8], v[11]), (0, 0, 0, 1))) if len(v) == 12 else Matrix.Identity(4)

    def put(doc, oid, m, deep=0):
        o = objs.get((doc, oid))
        if o is None or deep > 8:
            return
        for me in kids(o, 'mesh'):
            vs = [m @ Vector((float(v.get('x')), float(v.get('y')), float(v.get('z')))) for l in kids(me, 'vertices') for v in l]
            fs = [tuple(int(t.get(k)) for k in ('v1', 'v2', 'v3')) for l in kids(me, 'triangles') for t in l]
            left[0] -= len(fs)
            if left[0] < 0:
                raise ModelError('open_file: more than 1.5 million faces: too heavy to work with')
            fs = [f for f in fs if len(set(f)) == 3 and 0 <= min(f) and max(f) < len(vs)]
            me_ = bpy.data.meshes.new(o.get('name') or 'part')
            me_.from_pydata(vs, [], fs)
            me_.validate()
            bpy.context.scene.collection.objects.link(bpy.data.objects.new(o.get('name') or 'part', me_))
        for l in kids(o, 'components'):
            for c in l:
                other = next((v for k, v in c.attrib.items() if k.rsplit('}', 1)[-1] == 'path'), doc)
                put(other, c.get('objectid'), m @ mat(c.get('transform')), deep + 1)
    for d, root in docs.items():
        k = Matrix.Scale(scale.get(root.get('unit', 'millimeter'), 1), 4)
        for b in kids(root, 'build'):
            for it in b:
                other = next((v for q, v in it.attrib.items() if q.rsplit('}', 1)[-1] == 'path'), d)
                put(other, it.get('objectid'), k @ mat(it.get('transform')))


OBJ_MARK = b'# HiveMind: mm, Z is up'


def open_file(name, height=None):
    """A 3D file the user put in this chat (GLB, GLTF, STL, OBJ, PLY, 3MF, FBX) as one part in mm: standing on z = 0, in the middle. height = how high it gets."""
    want = str(name).strip().replace('\\', '/').split('/')[-1].lower()
    p = (OPTS.get('files') or {}).get(want)
    if not p:
        raise ModelError(f'open_file: there is no 3D file {name!r} in this chat')
    old = set(bpy.data.objects)
    ext = p.rsplit('.', 1)[-1]
    try:
        if ext in ('glb', 'gltf'):
            bpy.ops.import_scene.gltf(filepath=p)
        elif ext == 'stl':
            bpy.ops.wm.stl_import(filepath=p)
        elif ext == 'obj':
            # A plain .obj does not say which way is up; ours does.
            with open(p, 'rb') as f:
                ours = OBJ_MARK in f.read(400)
            if ours:
                bpy.ops.wm.obj_import(filepath=p, forward_axis='Y', up_axis='Z')
            else:
                bpy.ops.wm.obj_import(filepath=p)
        elif ext == 'ply':
            bpy.ops.wm.ply_import(filepath=p)
        elif ext == '3mf':
            read_3mf(p)
        else:
            bpy.ops.import_scene.fbx(filepath=p)
    except RuntimeError as e:
        raise ModelError(f'open_file: {name!r} cannot be opened: {str(e).strip().splitlines()[-1][:160]}')
    new = [o for o in bpy.data.objects if o not in old]
    shown = [o for o in new if o.type == 'MESH' and len(o.data.polygons) and not o.hide_render]
    # Rigs come with little helper shapes for their bones: those are not the model.
    helpers = {b.custom_shape for o in new if o.type == 'ARMATURE' for b in o.pose.bones if b.custom_shape}
    bones = sum(len(o.data.bones) for o in new if o.type == 'ARMATURE')
    names = [o.name for o in shown if o not in helpers]
    ms = [bake(o) for o in shown if o not in helpers]
    if not ms:
        raise ModelError(f'open_file: {name!r} has no shape in it')
    if sum(len(o.data.polygons) for o in ms) > 1_500_000:
        raise ModelError(f'open_file: {name!r} has more than 1.5 million faces: too heavy to work with')
    me = bpy.data.meshes.new('file')
    bm = bmesh.new()
    cols, textured = [], False
    for o in ms:
        # A low-poly model with a texture: finer faces first, or eyes and stripes in the picture are lost.
        while len(o.data.polygons) < 24000 and any(m and m.use_nodes and any(x.type == 'TEX_IMAGE' for x in m.node_tree.nodes) for m in o.data.materials):
            b2 = bmesh.new()
            b2.from_mesh(o.data)
            bmesh.ops.subdivide_edges(b2, edges=b2.edges, cuts=1, use_grid_fill=True)
            b2.to_mesh(o.data)
            b2.free()
        c, t = face_colours(o)
        cols.append(c)
        textured = textured or t
        bm.from_mesh(o.data)
    bm.to_mesh(me)
    bm.free()
    for o in new:
        bpy.data.objects.remove(o)
    o = link(me, want.rsplit('.', 1)[0].replace('-', '_') or 'model')
    colours = plain_colours(o, np.concatenate(cols))
    while me.uv_layers:
        me.uv_layers.remove(me.uv_layers[0])
    lo, hi = bounds(o)
    size = hi - lo
    if max(size) < 1e-9:
        raise ModelError(f'open_file: {name!r} has no size')
    k, why = 1000.0 if ext in ('glb', 'gltf', 'fbx') else 1.0, 'its own size'
    if height is not None:
        k, why = num(height, 'height') / max(1e-9, size.z), 'the height asked for'
    elif not 10 <= max(size) * k <= 500:
        k, why = 100 / max(size), 'its own size is not usable, so 100 mm at its longest (an assumption)'
    me.transform(Matrix.Scale(k, 4) @ Matrix.Translation((-(lo.x + hi.x) / 2, -(lo.y + hi.y) / 2, -lo.z)))
    weld(o, max(size) * k * 1e-5)
    lo, hi = bounds(o)
    n = loose_groups(o)[1]
    say(f'open_file {want}: {hi.x - lo.x:.0f} x {hi.y - lo.y:.0f} x {hi.z - lo.z:.0f} mm ({why}), {len(me.polygons)} faces, {n} loose piece{"" if n == 1 else "s"}, {"closed" if not open_edges(me) else "with open edges (blend it for printing)"}. '
        f'Colours{" (from its texture)" if textured else ""}: {colours}')
    say(f'{want} has {len(names)} part{"" if len(names) == 1 else "s"}: {", ".join(names[:12])}{" and more" if len(names) > 12 else ""}; {f"a skeleton of {bones} bones" if bones else "no bones"}; {"with" if textured else "no"} texture')
    say(f'{o.name} measured, width x depth per slice of its height from the ground up: {profile_words(profile_of([o]), hi.z - lo.z)}')
    return o


def pieces(part, most=40):
    """The loose pieces of a part (eyes, horns, armour that are their own shape), the largest first; the part itself goes."""
    o = bake(obj(part))
    g, n = loose_groups(o)
    if n < 2:
        return [o]
    f = np.array([g[p.vertices[0]] for p in o.data.polygons])
    area = np.empty(len(f), 'f')
    o.data.polygons.foreach_get('area', area)
    order = [int(i) for i in np.argsort(-np.bincount(f, area, n))][:int(num(most, 'most'))]
    out = []
    for i, k in enumerate(order):
        x = copy(o, f'{o.name}_{i + 1}')
        bm = bmesh.new()
        bm.from_mesh(x.data)
        bm.verts.ensure_lookup_table()
        bmesh.ops.delete(bm, geom=[v for v in bm.verts if g[v.index] != k], context='VERTS')
        bm.to_mesh(x.data)
        bm.free()
        lo, hi = bounds(x)
        c = (lo + hi) / 2
        say(f'piece [{i}] {x.name}: {hi.x - lo.x:.0f} x {hi.y - lo.y:.0f} x {hi.z - lo.z:.0f} mm, middle ({c.x:.0f}, {c.y:.0f}, {c.z:.0f})'.replace('piece [', 'number ['))
        out.append(x)
    if n > len(order):
        say(f'{n - len(order)} smaller loose pieces of {o.name} were left out')
    drop(o)
    return out


def take(part, x=None, y=None, z=None, name=None):
    """What of a part is inside a box, closed where it is cut: a horn, a tail, a head. x, y, z = (start, end) in mm; the part itself stays."""
    o = copy(bake(obj(part)), name)
    if x is None and y is None and z is None:
        raise ModelError('take: give x, y and/or z as (start, end) in mm')
    for i, r in enumerate((x, y, z)):
        if r is None:
            continue
        r = tuple(r)
        if len(r) != 2:
            raise ModelError(f'take: {"xyz"[i]} is (start, end) in mm')
        a, b = sorted(num(v, 'take') for v in r)
        for at, side in ((a, -1), (b, 1)):
            no = Vector([side if k == i else 0 for k in range(3)])
            bm = bmesh.new()
            bm.from_mesh(o.data)
            whole = all(len(e.link_faces) == 2 for e in bm.edges)
            co = Vector([at if k == i else 0 for k in range(3)])
            r_ = bmesh.ops.bisect_plane(bm, geom=bm.verts[:] + bm.edges[:] + bm.faces[:], plane_co=co, plane_no=no, dist=1e-5, clear_outer=True)
            rim = [e for e in r_['geom_cut'] if isinstance(e, bmesh.types.BMEdge) and e.is_valid and len(e.link_faces) == 1]
            if rim:
                colour = rim[0].link_faces[0].material_index
                made = bmesh.ops.triangle_fill(bm, edges=rim, use_beauty=True, normal=no)
                for f in made['geom']:
                    if isinstance(f, bmesh.types.BMFace):
                        f.material_index = colour
                if whole:
                    left = [e for e in bm.edges if len(e.link_faces) == 1]
                    if left:
                        bmesh.ops.holes_fill(bm, edges=left, sides=0)
                bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
            bm.to_mesh(o.data)
            bm.free()
    if not len(o.data.polygons):
        lo, hi = bounds(obj(part))
        raise ModelError(f'take: nothing of {obj(part).name} is in that box; it goes from ({lo.x:.0f}, {lo.y:.0f}, {lo.z:.0f}) to ({hi.x:.0f}, {hi.y:.0f}, {hi.z:.0f})')
    return o


# ---- R196: helpers for figures, animals and vehicles ---------------------------------------------------------------

class P(tuple):
    """A point (x, y, z) that adds, takes away and multiplies like a vector: on(head, (0, -1, 0)) + (0, 0, 5)."""

    def __new__(cls, v):
        return tuple.__new__(cls, (float(v[0]), float(v[1]), float(v[2])))

    def __add__(self, o):
        return P([a + num(b, 'point') for a, b in zip(self, vec(o, 'point'))])

    __radd__ = __add__

    def __sub__(self, o):
        return P([a - num(b, 'point') for a, b in zip(self, vec(o, 'point'))])

    def __rsub__(self, o):
        return P([num(b, 'point') - a for a, b in zip(self, vec(o, 'point'))])

    def __mul__(self, k):
        return P([a * num(k, 'factor') for a in self])

    __rmul__ = __mul__

    def __truediv__(self, k):
        return self * (1 / num(k, 'divisor'))

    def __neg__(self):
        return P([-a for a in self])


TREES = {}


def tree_cached(o):
    me = o.data
    n = len(me.vertices)
    key = (o.name, me.as_pointer(), n, tuple(me.vertices[0].co) if n else (), tuple(me.vertices[n - 1].co) if n else ())
    if TREES.get(o.name, (None,))[0] != key:
        TREES[o.name] = (key, tree_of(o))
    return TREES[o.name][1]


def skin_point(o, start, d):
    """Where a line from far out along d, back towards start, first meets the skin; with the normal there."""
    lo, hi = bounds(o)
    tree = tree_cached(o)
    far = start + d * ((hi - lo).length * 2 + 10)
    hit, n, _, _ = tree.ray_cast(far, -d)
    if hit is None:
        hit, n, _, _ = tree.find_nearest(start)
    if hit is None:
        raise ModelError(f'{o.name} has no skin to put something on')
    return hit, n.normalized()


def on_part(part):
    """The part something goes on: of a figure its torso, of a group (both horns) the first one."""
    if isinstance(part, (list, tuple)) and flat_list(part):
        part = part.torso if isinstance(part, Body) else flat_list(part)[0]
    return bake(obj(part, 'on: part'))


def on(part, direction=(0, -1, 0), at=None, out=0):
    """The point ON the skin of a part: from its middle (or from at) towards direction, where the skin is. out = mm above it."""
    if isinstance(part, P):
        return part  # a point already (body.tail_tip)
    o = on_part(part)
    d = vec(direction, 'direction')
    if d.length < 1e-9:
        raise ModelError('on: direction must not be (0, 0, 0): (0, -1, 0) is the front, (0, 0, 1) the top')
    d.normalize()
    lo, hi = bounds(o)
    start = vec(at, 'at') if at is not None else (lo + hi) / 2
    hit, n = skin_point(o, start, d)
    return P(hit + n * num(out, 'out'))


def put_on(part, at):
    """For ball(…, on=part) and disc(…, on=part): the point on its skin and the way the skin looks there. at is a direction, as in on(part, at), or a place in mm at that part."""
    v = vec(at, 'at')
    if isinstance(part, P):  # a point already (body.tail_tip)
        return Vector(part), v if v.length > 1e-9 else Vector((0, -1, 0))
    o = on_part(part)
    lo, hi = bounds(o)
    near = (hi - lo).length * 0.25
    start = None
    # Numbers up to 2 are a direction, like (0, -1, 0.3); larger ones at or near the part are a place.
    if max(abs(x) for x in v) > 2 and all(lo[i] - near <= v[i] <= hi[i] + near for i in range(3)):
        start, v = v, v - (lo + hi) / 2
        if v.length < 1e-6:
            v = Vector((0, -1, 0))
    p = Vector(on(o, v, start))
    return p, Vector(on(o, v, start, 1)) - p


def sec_ring(c, ax, w, d, rnd, n):
    """A superellipse around c: round = 2 is an ellipse, 4 a rounded box, 8 almost a box."""
    if w < 0.05 or d < 0.05:
        return [c]
    e = 2 / max(0.5, rnd)
    out = []
    for k in range(n):
        a = 2 * math.pi * k / n
        ca, sa = math.cos(a), math.sin(a)
        out.append(c + ax[0] * (w / 2 * math.copysign(abs(ca) ** e, ca)) + ax[1] * (d / 2 * math.copysign(abs(sa) ** e, sa)))
    return out


def smooth_rows(rows, steps=5):
    """Catmull-Rom between table rows (every column a number), so few sections still make a smooth body."""
    if len(rows) < 3:
        return rows
    out = []
    for i in range(len(rows) - 1):
        p0, p1, p2, p3 = rows[max(i - 1, 0)], rows[i], rows[i + 1], rows[min(i + 2, len(rows) - 1)]
        for k in range(steps):
            t = k / steps
            out.append([0.5 * ((2 * b) + (c - a) * t + (2 * a - 5 * b + 4 * c - dd) * t * t + (3 * b - a - 3 * c + dd) * t ** 3) for a, b, c, dd in zip(p0, p1, p2, p3)])
    out.append(rows[-1])
    # The along-axis place must keep growing, and no width below 0.
    for i in range(1, len(out)):
        out[i][0] = max(out[i][0], out[i - 1][0] + 1e-3)
    for r in out:
        r[1], r[2] = max(0, r[1]), max(0, r[2])
    return out


LOFT_AXES = {
    'z': (lambda p, a, b: Vector((a, b, p)), (Vector((1, 0, 0)), Vector((0, 1, 0)))),
    'y': (lambda p, a, b: Vector((a, p, b)), (Vector((1, 0, 0)), Vector((0, 0, 1)))),
    'x': (lambda p, a, b: Vector((p, a, b)), (Vector((0, 1, 0)), Vector((0, 0, 1)))),
}


def section_of(s, axis):
    """A section the way models also write it: the place as a point, the size as a pair, one width for a round one."""
    if isinstance(s, dict):
        s = list(s.values())
    s = [list(x) if isinstance(x, (list, tuple, Vector)) else x for x in s] if isinstance(s, (list, tuple, Vector)) else []
    if s and isinstance(s[0], list) and len(s[0]) == 3:
        at = {'z': 2, 'y': 1, 'x': 0}[axis]
        off = [v for i, v in enumerate(s[0]) if i != at]
        size = [v for x in s[1:] for v in (x if isinstance(x, list) else [x])][:2]
        return [s[0][at], *(size * 2 if len(size) == 1 else size), *off] if size else []
    flat = [v for x in s for v in (x if isinstance(x, list) else [x])]
    return [flat[0], flat[1], flat[1]] if len(flat) == 2 else flat


def loft(name, sections, color=None, axis='z', round=2, segments=40, both=False):
    """A body from cross-sections: [(place, width, depth, dx, dy), …] along axis. Width 0 at an end = a point."""
    ax = LOFT_AXES.get(str(axis).lower())
    if not ax:
        raise ModelError('loft: axis is "z" (standing: sections are (z, width, depth, dx, dy)), "y" (lying, front to back: (y, width, height, dx, dz)) or "x"')
    rows = []
    for s in sections:
        s = section_of(s, str(axis).lower())
        if not 3 <= len(s) <= 5:
            say = {'z': '(z, width, depth, dx, dy)', 'y': '(y, width, height, dx, dz)'}.get(str(axis).lower(), '(x, depth, height, dy, dz)')
            raise ModelError(f'loft: each section is {say}, the last two may be left out: loft("{name}", [(0, 30, 24), (20, 40, 30), (45, 22, 18)], "green", axis="{axis}")')
        rows.append([num(x, 'loft section') for x in s] + [0] * (5 - len(s)))
    if len(rows) < 2:
        raise ModelError('loft needs at least two sections')
    rows.sort(key=lambda r: r[0])
    if min(min(r[1], r[2]) for r in rows) < 0:
        raise ModelError('loft: a width or depth is never below 0')
    if rows[-1][0] - rows[0][0] < 1e-3:
        raise ModelError('loft: the sections are all at the same place')
    make, axes = ax
    n = int(max(8, min(96, num(segments, 'segments'))))
    rnd = num(round, 'round')
    rings = [sec_ring(make(p, dx, dy), axes, w, d, rnd, n) for p, w, d, dx, dy in smooth_rows(rows)]
    # A point at an end is fine; a point in the middle splits the body: it gets a tiny ring instead.
    for i in range(1, len(rings) - 1):
        if len(rings[i]) == 1:
            rings[i] = sec_ring(rings[i][0], axes, 0.1, 0.1, 2, n)
    o = grid_solid(rings, name, color)
    # blend() rounds the flat ends (a torso was a bell); the ring is remembered on the mesh, so it moves with the part.
    for tag, ring in (('hm_end0', rings[0]), ('hm_end1', rings[-1])):
        at = o.data.attributes.new(tag, 'INT', 'POINT')
        total = sum(len(r) for r in rings)
        first = 0 if tag == 'hm_end0' else total - len(ring)
        if len(ring) > 2 and len(o.data.vertices) == total:
            for i in range(first, first + len(ring)):
                at.data[i].value = 1
    return [o, mirror(o)] if both and abs((bounds(o)[0].x + bounds(o)[1].x) / 2) > 0.5 else o


def round_ends(x, floor, whole):
    """Half-round caps for the flat ends of a loft that go into a blend; an end that stands on the ground stays flat."""
    me = x.data
    caps = []
    for tag in ('hm_end0', 'hm_end1'):
        at = me.attributes.get(tag)
        ring = [me.vertices[i].co.copy() for i, d in enumerate(at.data) if d.value] if at else []
        if len(ring) < 6:
            continue
        c = sum(ring, Vector()) / len(ring)
        if min(p.z for p in ring) < floor + whole * 0.02:
            continue
        u = max((p - c for p in ring), key=lambda v: v.length)
        n = max((u.cross(p - c) for p in ring), key=lambda v: v.length)
        if n.length < 1e-6:
            continue
        n.normalize()
        w = n.cross(u.normalized())
        v = w * max(abs((p - c).dot(w)) for p in ring)
        middle = sum((p.co for p in me.vertices), Vector()) / len(me.vertices)
        if n.dot(c - middle) < 0:
            n = -n
        caps.append((c, u, v, n * min(u.length, v.length) * 0.6))
    if not caps:
        return
    bm = bmesh.new()
    bm.from_mesh(me)
    mat = me.polygons[0].material_index if len(me.polygons) else 0
    for c, u, v, h in caps:
        ball_ = bmesh.ops.create_uvsphere(bm, u_segments=32, v_segments=16, radius=1)
        for p in ball_['verts']:
            p.co = c + u * p.co.x + v * p.co.y + h * p.co.z
        fs = {f for p in ball_['verts'] for f in p.link_faces}
        for f in fs:
            f.material_index = mat
        if u.cross(v).dot(h) < 0:
            bmesh.ops.reverse_faces(bm, faces=list(fs))
    bm.to_mesh(me)
    bm.free()
    me.update()


def lerp_table(tab, z):
    if z <= tab[0][0]:
        return tab[0][1:]
    for a, b in zip(tab, tab[1:]):
        if a[0] <= z <= b[0]:
            t = (z - a[0]) / max(1e-9, b[0] - a[0])
            return [x + (y - x) * t for x, y in zip(a[1:], b[1:])]
    return tab[-1][1:]


def profile(name, front, side, color=None, round=2, segments=40):
    """A standing body from two outlines: front [(z, width), …] or [(z, x_left, x_right), …] and side [(z, y_front, y_back), …]."""
    f, s = [], []
    for p in front:
        p = [num(x, 'front outline') for x in p]
        if len(p) == 2:
            f.append([p[0], -p[1] / 2, p[1] / 2])
        elif len(p) == 3:
            f.append(p)
        else:
            raise ModelError('profile: front is [(z, width), …] or [(z, x_left, x_right), …]')
    for p in side:
        p = [num(x, 'side outline') for x in p]
        if len(p) != 3:
            raise ModelError('profile: side is [(z, y_front, y_back), …]; the front is the lower y (the face looks to -y)')
        s.append(p)
    f.sort()
    s.sort()
    if len(f) < 2 or len(s) < 2:
        raise ModelError('profile needs at least two points in each outline')
    z0, z1 = max(f[0][0], s[0][0]), min(f[-1][0], s[-1][0])
    if z1 - z0 < 1e-3:
        raise ModelError('profile: the front and the side outline must cover the same heights')
    zs = sorted({z for z in [r[0] for r in f] + [r[0] for r in s] if z0 <= z <= z1} | {z0, z1})
    secs = []
    for z in zs:
        xl, xr = lerp_table(f, z)
        yf, yb = lerp_table(s, z)
        secs.append((z, abs(xr - xl), abs(yb - yf), (xl + xr) / 2, (yf + yb) / 2))
    return loft(name, secs, color, 'z', round, segments)


def frame_of(n, t=None):
    """Three axes: u (side), n (out of the skin), t (along)."""
    n = n.normalized()
    t = (t or Vector((0, 0, 1))) - n * n.dot(t or Vector((0, 0, 1)))
    if t.length < 1e-6:
        t = n.orthogonal()
    t.normalize()
    return n.cross(t).normalized(), n, t


def oriented_ball(name, c, size, axes, color=None):
    """A ball with its width along axes[0], depth along axes[1], height along axes[2]."""
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=32, v_segments=16, radius=0.5)
    rot = Matrix((axes[0], axes[1], axes[2])).transposed().to_4x4()
    bmesh.ops.transform(bm, matrix=Matrix.Translation(c) @ rot @ Matrix.Diagonal((*size, 1)), verts=bm.verts)
    return from_bm(bm, name, color)


def pair(x0, x1, t):
    if isinstance(x0, (list, tuple)):
        a, b = num(x0[0]), num(x0[-1])
        return a + (b - a) * t
    return num(x0) if x1 is None else num(x0) + (num(x1) - num(x0)) * t


def plates(name, start, end, n, width, thick=2, color=None, on=None, facing=(0, -1, 0), overlap=1.25):
    """n flat plates in a row from start to end (belly plates, armour, scales). on = the part they lie on."""
    a, b = vec(start, 'start'), vec(end, 'end')
    n = int(num(n, 'n'))
    if not 1 <= n <= 60:
        raise ModelError('plates: n is 1 to 60')
    line = b - a
    if line.length < 1e-3:
        raise ModelError('plates: start and end are the same point')
    t = line.normalized()
    th = num(thick, 'thick')
    base = obj(on, 'on') if on is not None else None
    out = []
    for i in range(n):
        f = (i + 0.5) / n
        c = a + line * f
        w = pair(width, None, f)
        if base is not None:
            hit, nrm = skin_point(bake(base), c, vec(facing, 'facing').normalized())
            c = hit + nrm * th * 0.15
        else:
            nrm = vec(facing, 'facing')
        u, nn, tt = frame_of(nrm, t)
        out.append(oriented_ball(f'{name}_{i + 1}' if i else str(name), c, (w, th, line.length / n * num(overlap, 'overlap')), (u, nn, tt), color))
    return out


def resample(pts, n):
    """n points evenly along a line through pts."""
    pts, _ = curve_points(pts, [1] * len(pts), 12)
    lens = [0]
    for p, q in zip(pts, pts[1:]):
        lens.append(lens[-1] + (q - p).length)
    out = []
    for i in range(n):
        want = lens[-1] * (i / max(1, n - 1) if n > 1 else 0.5)
        k = max(1, next((j for j, L in enumerate(lens) if L >= want), len(lens) - 1))
        t = (want - lens[k - 1]) / max(1e-9, lens[k] - lens[k - 1])
        out.append(pts[k - 1] + (pts[k] - pts[k - 1]) * t)
    return out


def spikes(name, points, n, length, r=None, color=None, on=None, toward=(0, 0, 1), lean=(0, 0, 0)):
    """n spikes along a line through points (back plates, a crest, thorns). on = the part: each stands ON its skin, pointing out."""
    pts = [vec(p, 'points') for p in points]
    if len(pts) < 2:
        raise ModelError('spikes: points is a line of at least two (x, y, z)')
    n = int(num(n, 'n'))
    if not 1 <= n <= 80:
        raise ModelError('spikes: n is 1 to 80')
    base = bake(obj(on, 'on')) if on is not None else None
    ln = vec(lean, 'lean')
    out = []
    for i, p in enumerate(resample(pts, n)):
        f = i / max(1, n - 1)
        L = pair(length, None, f)
        rad = pair(r, None, f) if r is not None else L * 0.3
        if base is not None:
            lo, hi = bounds(base)
            mid = (lo + hi) / 2
            d = vec(toward, 'toward').normalized()
            hit, nrm = skin_point(base, p, d)
            way = (nrm + ln).normalized()
            p = hit - way * rad * 0.6
        else:
            way = (vec(toward, 'toward') + ln).normalized()
        out.append(cone(f'{name}_{i + 1}' if i else str(name), p, p + way * (L + rad * 0.6), rad, 0, color))
    return out


def claws(name, at, toward=(0, -1, 0), n=3, length=8, r=2, spread=25, color='white', curl=25, both=True, blunt=False):
    """A set of claws or fingers fanned out from one point (blunt=True: fingers). both: the other side too."""
    p, d = vec(at, 'at'), vec(toward, 'toward')
    if d.length < 1e-9:
        raise ModelError('claws: toward is a direction like (0, -1, 0) (forward)')
    d.normalize()
    up = Vector((0, 0, 1)) if abs(d.z) < 0.9 else Vector((0, 1, 0))
    side = d.cross(up).normalized()
    upv = side.cross(d).normalized()
    n = int(num(n, 'n'))
    if not 1 <= n <= 10:
        raise ModelError('claws: n is 1 to 10')
    L, rr = num(length, 'length'), num(r, 'r')
    out = []
    for i in range(n):
        a = math.radians(num(spread, 'spread') * (i - (n - 1) / 2))
        dd = (d * math.cos(a) + side * math.sin(a)).normalized()
        c = math.radians(num(curl, 'curl'))
        mid = p + dd * L * 0.55
        tip = mid + (dd * math.cos(c) - upv * math.sin(c)).normalized() * L * 0.45
        out.append(limb(f'{name}_{i + 1}' if i else str(name), [p, mid, tip], [rr, rr * 0.8, rr * 0.6 if blunt else 0.3], color, round_ends=True))
    if both and abs(p.x) > 0.5:
        out += [mirror(o) for o in out]
    return out


def eye(name, at, r, color='white', pupil='black', look=(0, -1, 0), lid=None, both=True, on=None):
    """An eye: eyeball, pupil and (lid = a colour) an upper lid. on = the head: it sinks a third into its skin."""
    if not OPTS.get('figure'):
        EYES.append(str(name))
    p, rr = vec(at, 'at'), num(r, 'r')
    lk = vec(look, 'look').normalized()
    if on is not None:
        head = bake(obj(on, 'eye: on'))
        lo, hi = bounds(head)
        d = p - (lo + hi) / 2
        hit, nrm = skin_point(head, p, d.normalized() if d.length > 1e-6 else lk)
        p = hit - nrm * rr * 0.35
    e = ball(str(name), p, rr * 2, color)
    u, nn, tt = frame_of(lk)
    extra = [oriented_ball('_pupil', p + lk * rr * 0.86, (rr * 0.95, rr * 0.4, rr * 0.95), (u, nn, tt), pupil)]
    if lid:
        cap = ball('_lid', p + Vector((0, 0, rr * 0.08)), rr * 2.25, lid)
        cut(cap, box('_lidcut', (p.x - rr * 2, p.x + rr * 2), (p.y - rr * 2, p.y + rr * 2), (p.z - rr * 2, p.z + rr * 0.25)))
        extra.append(cap)
    # One piece with its colours: a blend sets it on the skin as a whole (a loose pupil was moved away from its eye).
    pour(e, extra)
    for x in extra:
        drop(x)
    return [e, mirror(e)] if both and abs(p.x) > 0.5 else e


def mouth(part, at, width, height=None, depth=None, smile=0.25):
    """Cuts a mouth into a part: a curved slot across its skin at at (smile > 0 lifts the corners)."""
    o = bake(obj(part, 'mouth: part'))
    p, w = vec(at, 'at'), num(width, 'width')
    h = num(height, 'height') if height is not None else w * 0.16
    dp = num(depth, 'depth') if depth is not None else w * 0.22
    lo, hi = bounds(o)
    hit, nrm = skin_point(o, p, (p - (lo + hi) / 2).normalized() if (p - (lo + hi) / 2).length > 1e-6 else Vector((0, -1, 0)))
    side = nrm.cross(Vector((0, 0, 1)))
    side = side.normalized() if side.length > 1e-6 else Vector((1, 0, 0))
    lift = Vector((0, 0, num(smile, 'smile') * w * 0.25))
    pts = []
    for k in (-1, -0.5, 0, 0.5, 1):
        q = hit + side * (w / 2 * k) + lift * (k * k)
        s, _ = skin_point(o, q, nrm)
        pts.append(s)
    cutter = limb('_mouth', pts, [dp * 0.45, dp * 0.85, dp, dp * 0.85, dp * 0.45], flat=max(0.1, min(1, h / 2 / max(dp, 1e-3))))
    return cut(o, cutter)


def cloth(name, z, r, at=(0, 0), wall=1.5, folds=0, around=360, toward=(0, 1), depth=1.0, color=None):
    """A thin cloth shell: a skirt (around=360) or a cape (around=200, toward=(0, 1) = the back). z = (bottom, top), r = (bottom, top)."""
    (z0, z1) = rng(z, 'z')
    if isinstance(r, (int, float)):
        r = (r, r)
    rb, rt = num(r[0], 'r'), num(r[-1], 'r')
    wl = num(wall, 'wall')
    if wl <= 0 or wl >= min(rb, rt):
        raise ModelError('cloth: the wall must be above 0 and thinner than the radius')
    cx, cy = (num(at[0], 'at'), num(at[1], 'at')) if len(at) >= 2 else (0, 0)
    arc = max(20, min(360, num(around, 'around')))
    closed = arc >= 359.9
    mid = math.atan2(num(toward[1], 'toward'), num(toward[0], 'toward'))
    na = 72 if closed else max(8, int(72 * arc / 360))
    angles = [mid - math.radians(arc) / 2 + math.radians(arc) * k / (na if closed else na - 1) for k in range(na)]
    levels = 14
    nf, dp = int(num(folds, 'folds')), num(depth, 'depth')
    bm = bmesh.new()
    rows = []
    for li in range(levels + 1):
        f = li / levels  # 0 = bottom
        zz = z0 + (z1 - z0) * f
        rr = rb + (rt - rb) * f
        wave = (1 - f) ** 1.5 * rb * 0.09
        ring_o, ring_i = [], []
        for a in angles:
            ro = rr + (wave * math.sin(a * nf) if nf else 0)
            for rad, ring_ in ((ro, ring_o), (ro - wl, ring_i)):
                ring_.append(bm.verts.new((cx + rad * math.cos(a), cy + rad * math.sin(a) * dp, zz)))
        rows.append((ring_o, ring_i))
    m = len(angles)
    seg = range(m) if closed else range(m - 1)
    for (oa, ia), (ob, ib) in zip(rows, rows[1:]):
        for k in seg:
            j = (k + 1) % m
            bm.faces.new([oa[k], oa[j], ob[j], ob[k]])
            bm.faces.new([ia[k], ib[k], ib[j], ia[j]])
        if not closed:
            bm.faces.new([oa[0], ob[0], ib[0], ia[0]])
            bm.faces.new([oa[-1], ia[-1], ib[-1], ob[-1]])
    for (o_, i_), up in ((rows[0], False), (rows[-1], True)):
        for k in seg:
            j = (k + 1) % m
            bm.faces.new([o_[k], i_[k], i_[j], o_[j]] if up else [o_[k], o_[j], i_[j], i_[k]])
    return from_bm(bm, name, color)


def hair(name, on, n=12, length=20, r=2.5, around=(0, 0.3, 1), spread=70, fall=0.6, curl=0, color='brown'):
    """n hair locks growing out of the skin of a head (on), around a direction, falling down by fall (0 to 1)."""
    head = bake(obj(on, 'hair: on'))
    n = int(num(n, 'n'))
    if not 1 <= n <= 60:
        raise ModelError('hair: n is 1 to 60')
    axis = vec(around, 'around').normalized()
    u = axis.orthogonal().normalized()
    v = axis.cross(u)
    lo, hi = bounds(head)
    mid = (lo + hi) / 2
    L, rr, fl = num(length, 'length'), num(r, 'r'), max(0, min(1, num(fall, 'fall')))
    gold = math.pi * (3 - math.sqrt(5))
    out = []
    for i in range(n):
        k = math.sqrt((i + 0.5) / n) * math.radians(num(spread, 'spread'))
        a = i * gold
        d = (axis * math.cos(k) + (u * math.cos(a) + v * math.sin(a)) * math.sin(k)).normalized()
        hit, nrm = skin_point(head, mid, d)
        root = hit - nrm * rr * 0.5
        down = Vector((0, 0, -1))
        side = nrm.cross(down)
        side = side.normalized() if side.length > 1e-6 else Vector((1, 0, 0))
        way = (nrm * (1 - fl) + down * fl + nrm * 0.15).normalized()
        pts = [root]
        for k in range(4):
            q = pts[-1] + way * L * 0.25 + side * num(curl, 'curl') * 0.06 * (1 if k % 2 else -1)
            # Over the skull the lock lies on the skin; below it, it hangs free.
            s, sn = skin_point(head, q, (q - mid).normalized() if (q - mid).length > 1e-6 else nrm)
            if (q - mid).length < (s - mid).length + rr * 0.6:
                q = s + sn * rr * 0.6
            pts.append(q)
        out.append(limb(f'{name}_{i + 1}' if i else str(name), pts, [rr, rr, rr * 0.8, rr * 0.5, 0.4], color))
    return out


class Body(list):
    """The parts of a creature(): a list for blend(), and each part by name (body.head, body.torso, body.snout, body.tail)."""

    def __getattr__(self, key):
        near = {'hand': 'hands', 'arm': 'arms', 'leg': 'legs', 'foot': 'feet', 'ear': 'ears', 'body': 'torso', 'chest': 'torso', 'shoulders': 'shoulder', 'muzzle': 'snout', 'mane': 'neck'}.get(key)
        if near and near in self.__dict__:
            return self.__dict__[near]
        if key.startswith('_'):
            raise AttributeError(key)
        raise ModelError(f'this creature has no part "{key}"; it has: {", ".join(k for k in self.__dict__)}')

    def __getitem__(self, key):
        return (self if key in ('body', 'parts', 'all') else getattr(self, key)) if isinstance(key, str) else list.__getitem__(self, key)


# Names the AI makes up for options that exist under another name.
CREATURE_WORDS = {
    'body_color': 'color', 'colour': 'color', 'skin_color': 'color', 'belly_plate_color': 'belly_color', 'plate_color': 'belly_color', 'belly_plates_color': 'belly_color', 'stomach_color': 'belly_color',
    'head_size': 'head', 'neck_length': 'neck', 'shoulder_width': 'shoulders', 'belly_width': 'belly', 'leg_length': 'legs', 'foot_size': 'feet', 'arm_length': 'arms', 'leg_thickness': 'leg_thick', 'arm_thickness': 'arm_thick',
    'tail_length': 'tail', 'tail_thickness': 'tail_thick', 'tail_curl': 'tail_up', 'muzzle': 'snout', 'snout_length': 'snout', 'muzzle_width': 'snout_width', 'ear_length': 'ears', 'ear_size': 'ears', 'ear_inner_color': 'ear_color', 'inner_ear_color': 'ear_color',
    'horn_length': 'horn', 'horn_size': 'horn', 'horns_length': 'horns', 'horns_color': 'horn_color', 'back_spikes': 'spikes', 'spikes_color': 'spike_color', 'spike_length': 'spike_size', 'plates': 'belly_plates',
    'hand_claws': 'claws', 'fingers': 'claws', 'toe_claws': 'toes', 'foot_claws': 'toes', 'hand_claw_color': 'claw_color', 'claws_color': 'claw_color', 'toe_color': 'claw_color', 'toe_claw_color': 'claw_color', 'toe_claw_size': 'toe_size',
    'mouth_size': 'mouth_width', 'wide_mouth': 'mouth_width', 'eye_height': 'eyes_up', 'eyes_on_top': 'eyes_up', 'eye_size': 'eyes', 'eyes_color': 'eye_color', 'pupil_color': 'pupil', 'fangs': 'teeth', 'arm_pose': 'pose', 'leg_spread': 'stance', 'leg_stance': 'stance', 'wide': 'stance',
}


CREATURE_POSES = ('ready', 'down', 'forward', 'up', 'out')


BODIES = {}  # the parts of each creature() by name
JOINTS = {}  # its bones: (name, parent, from, to, how thick)
BENDS = []  # what bend() asked
STIFF = {}  # the skins of a mascot()'s thing: they never bend along with an arm
BEND_WORDS = {'upper_arm': 'arm', 'elbow': 'forearm', 'lower_arm': 'forearm', 'wrist': 'hand', 'thigh': 'leg', 'upper_leg': 'leg', 'knee': 'shin', 'lower_leg': 'shin', 'ankle': 'foot', 'shoulder': 'arm', 'hip': 'leg'}


def bend(body, part, front=0, out=0, turn=0):
    """Pose a creature() by its skeleton, in degrees. front: the arm, leg or head goes to the front (a tail: up). out: sideways, away from the middle. turn: the head or chest looks to its own left."""
    if not JOINTS:
        raise ModelError('bend: only a creature() or mascot() has a skeleton; make the figure with that first')
    names = [b[0] for b in list(JOINTS.values())[-1]]
    k = str(part).lower().strip().replace(' ', '_').replace('.l', '_left').replace('.r', '_right')
    side = 'left' if re.search(r'(^|_)(left|l)(_|$)', k) else 'right' if re.search(r'(^|_)(right|r)(_|$)', k) else None
    core = re.sub(r'(^|_)(left|right|l|r)(?=_|$)', '', k).strip('_')
    core = BEND_WORDS.get(core, core)
    core = BEND_WORDS.get(core[:-1], core[:-1]) if core not in names and core.endswith('s') and core != 'hips' else core
    core = {'feet': 'foot', 'body': 'chest', 'torso': 'chest', 'spine': 'chest'}.get(core, core)
    hit = [n for n in names if n == core or n == f'{side}_{core}' or (side is None and n in (f'left_{core}', f'right_{core}'))]
    if not hit:
        raise ModelError(f'bend: no bone "{part}"; there are: {", ".join(names)}')
    cap = lambda v: max(-170.0, min(170.0, num(v, 'degrees')))
    for n in hit:
        BENDS.append((n, cap(front), cap(out), cap(turn)))
    return body


HELD = []  # what hold() and wear() asked: (figure, parts, bone, how it lies, given direction)
GEAR = []  # (skin of a held thing, its bone): it never bends, it goes along with that bone
SKULLS = {}  # each creature()'s head: middle, width, height, eye radius
FIGS = {}  # each creature()'s measures, for hat(), cape() and staff()


def held(body, parts, what):
    if not JOINTS:
        raise ModelError(f'{what}: only a creature() or mascot() has hands and a head; make the figure with that first')
    mine = [o for o in flat_list(parts) if isinstance(o, bpy.types.Object)]
    if not mine:
        raise ModelError(f'{what}(body, part, ...) needs the finished part, for example {what}(body, sword)')
    for o in mine:
        o['hm_held'] = 1
        o.hide_render = True
    return list(JOINTS)[-1], mine


def hold(body, *parts, hand='right', point=None):
    """A thing in the hand (sword, staff, cup) or on the arm (a shield). Made anywhere, at any place: code puts it in the hand, upright, and it goes along with the arm. point: the way its top points."""
    side = 'left' if str(hand).lower().startswith('l') else 'right'
    who, mine = held(body, parts, 'hold')
    HELD.append((who, mine, f'{side}_hand', 'hand', None if point is None else vec(point, 'point')))
    return body


def wear(body, *parts):
    """A hat, helmet or crown on the head, above the eyes. Made anywhere (standing up, z = up): code puts it on the head and fits its width."""
    who, mine = held(body, parts, 'wear')
    HELD.append((who, mine, 'head', 'head', None))
    return body


def star(name, at, r, thick=2, color='gold', points=5, toward=None, on=None):
    """A flat star lying against a surface, like disc(): at = the middle of its back, or with on=part a direction or place on its skin."""
    c, out = (vec(at, 'at'), (0, -1, 0)) if on is None else put_on(on, at)
    r, h, n = num(r, 'r'), num(thick, 'thick'), int(max(3, min(12, num(points, 'points'))))
    t = vec(out if toward is None else toward, 'toward')
    if t.length < 1e-9 or r <= 0 or h <= 0:
        raise ModelError('star: r and thick are above 0 and toward is a direction: (0, -1, 0) looks to the front')
    u, t, v = frame_of(t)  # v: up along the surface, so one point looks up
    ring_ = lambda up: [c + t * up + (u * math.sin(k * math.pi / n) + v * math.cos(k * math.pi / n)) * r * (0.45 if k % 2 else 1) for k in range(2 * n)]
    low = -min(h, r) * 0.25
    return grid_solid([[c + t * low], ring_(low), ring_(h), [c + t * (h + min(h, r) * 0.3)]], name, color, smooth=False)


def figure_of(body, name, what):
    """body and name in any order, and the measures of the figure it goes on."""
    if isinstance(body, str) and not isinstance(name, str):
        body, name = name, body
    if not FIGS:
        raise ModelError(f'{what}: make the figure with creature() first (a mascot() has no head or shoulders: build it as a part in its list)')
    return body, str(name), list(FIGS.values())[-1]


def hat(body, name='hat', color='purple', style='pointed', height=1.0, brim=1.45, bend=0.25, band='gold', buckle=None, stars=0, star_color='gold'):
    """A finished hat with a brim that fits the head of a creature(), put on by code above its eyes. height = share of the head, brim = its width in heads, bend = how far the point leans."""
    body, name, f = figure_of(body, name, 'hat')
    style = str(style).lower()
    if style not in ('pointed', 'top', 'round'):
        raise ModelError('hat: style is "pointed", "top" or "round"')
    w, H = f['head'][1], f['height']
    tall = f['head'][2] * max(0.25, min(2.5, num(height, 'height')))
    R = w / 2 * max(1.0, min(1.65, num(brim, 'brim')))
    t = max(1.6, H * 0.022)
    r = min(w * 0.42, R * 0.8)
    lean = max(-1, min(1, num(bend, 'bend'))) if style == 'pointed' else 0
    circle = lambda rr, z, dx=0, dy=0: [Vector((dx + rr * math.cos(a), dy + rr * math.sin(a), z)) for a in (2 * math.pi * i / 64 for i in range(64))]
    # How wide the crown is at each share of its height.
    wide = {'pointed': lambda s: r * (1 - s) ** 0.92 + max(0.9, H * 0.012) * s, 'top': lambda s: r * (0.94 + 0.12 * s * s), 'round': lambda s: r * math.sqrt(max(0.0025, 1 - s * s))}[style]
    side = lambda s: tall * lean * 0.35 * s * s
    rows = [circle(R - t * 0.4, 0), circle(R, t * 0.5), circle(R - t * 0.4, t), circle(r * 1.08, t * 1.15)]
    rows += [circle(wide(s), t * 1.15 + (tall - t) * s, side(s), side(s) * 0.4) for s in (k / 16 for k in range(1, 17))]
    crown = grid_solid(rows, name, color)
    parts = [crown]
    if band:
        b = max(2.0, tall * 0.13)
        out_ = lambda s: wide(s) + max(0.9, H * 0.011)
        s1 = min(0.4, b / tall)
        low, high = t * 1.0, t * 1.15 + (tall - t) * s1
        parts.append(grid_solid([circle(max(out_(0), r * 1.08 + 0.7), low), circle(out_(s1), high)], f'{name}_band', band))
        if buckle:
            y = -out_(s1 / 2)
            z, h = (low + high) / 2, (high - low) * 0.62
            q = box(f'{name}_buckle', (-h * 1.15, h * 1.15), (y - 1.0, y + 1.6), (z - h, z + h), buckle)
            cut(q, box('_buckle_hole', (-h * 0.6, h * 0.6), (y - 2, y - 0.1), (z - h * 0.5, z + h * 0.5)))
            parts.append(q)
    for i in range(int(max(0, min(8, num(stars, 'stars'))))):
        # The first one in the middle of the front, the others around it.
        s, a = (0.42, 0) if i == 0 else (0.3 + 0.12 * (i % 3), (1 if i % 2 else -1) * (0.55 + 0.45 * (i // 2)))
        d = Vector((math.sin(a), -math.cos(a), 0))
        p, n = skin_point(crown, Vector((side(s), side(s) * 0.4, t + (tall - t) * s)), d)
        parts.append(star(f'{name}_star', p, max(2.0, wide(s) * (0.42 if i == 0 else 0.3)), max(1.3, H * 0.016), star_color, toward=n))
    wear(body, *parts)
    return body


def cape(body, name='cape', color='red', length=0.85, wide=1.35, folds=5, collar=True, clasp='gold'):
    """A cape that hangs from the shoulders of a creature() down its back, with a collar and a clasp in front. length = share of the way to the ground, wide = how far it spreads at the bottom."""
    body, name, f = figure_of(body, name, 'cape')
    H = f['height']
    reach, flare, wall = max(0.2, min(0.97, num(length, 'length'))), max(1.0, min(2.2, num(wide, 'wide'))), max(1.6, H * 0.02)
    top = f['top']
    low = top * (1 - reach)
    half = math.radians(80)
    n, levels = 40, 18
    angles = [half - 2 * half * i / (n - 1) for i in range(n)]
    W, D = f['shoulder_out'], 0.0
    rows = []
    for k in range(levels + 1):
        t = k / levels
        z = top + (low - top) * t
        w, d, y = torso_at(f, z)
        W, D = max(W, w * 0.5), max(D, d * 0.5)
        grow = (0.86 + 0.18 * min(1, t / 0.25)) * (1 + (flare - 1) * t)
        a_, b_ = W * grow, D * grow
        wave = H * 0.022 * t * min(1, max(0, num(folds, 'folds')))
        inner = []
        for a in angles:
            q = 1 / math.sqrt((math.sin(a) / a_) ** 2 + (math.cos(a) / b_) ** 2) + wave * math.sin(a * num(folds, 'folds') * 2)
            inner.append((math.sin(a) * q, y + math.cos(a) * q, math.sin(a), math.cos(a)))
        rows.append([Vector((x, yy, z)) for x, yy, _, _ in inner] + [Vector((x + sx * wall, yy + sy * wall, z)) for x, yy, sx, sy in reversed(inner)])
    parts = [grid_solid(rows, name, color)]
    if collar:
        # Round the neck, lying on the chest in front: below the chin of a big head, where it is seen.
        thick = max(1.4, H * 0.024)
        pts = []
        for a in (math.radians(-176 + 352 * i / 12) for i in range(13)):
            z = top + H * 0.01 - H * 0.05 * (1 - math.cos(a)) / 2
            w, d, y = torso_at(f, z)
            pts.append((math.sin(a) * w * 0.5, y + math.cos(a) * d * 0.5, z))
        parts.append(limb(f'{name}_collar', pts, thick, color))
        if clasp:
            parts.append(ball(f'{name}_clasp', (0, pts[0][1] - thick * 0.6, pts[0][2]), max(3.2, H * 0.055), clasp))
    who, mine = held(body, parts, 'cape')
    HELD.append((who, mine, 'chest', 'as made', None))
    return body


def staff(body, name='staff', hand='right', color='brown', top='orb', top_color='cyan', length=1.0, thick=0.036):
    """A long staff that stands on the ground in the hand of a creature(). top = "orb", "crystal", "star" or "none"."""
    body, name, f = figure_of(body, name, 'staff')
    top = str(top or 'none').lower()
    if top not in ('orb', 'crystal', 'star', 'none'):
        raise ModelError('staff: top is "orb", "crystal", "star" or "none"')
    H = f['height']
    L, r = H * max(0.6, min(1.3, num(length, 'length'))), max(1.3, H * max(0.02, min(0.1, num(thick, 'thick'))) / 2)
    size = max(5.0, H * 0.12)
    end = L - (size * 0.8 if top != 'none' else r)
    parts = [limb(name, [(0, 0, r), (0, 0, end)], [r, r], color)]
    if top != 'none':
        # A cup under the top, wide enough to hold it.
        parts.append(ball(f'{name}_cup', (0, 0, end), (size * 0.62, size * 0.62, size * 0.5), color))
    c = (0, 0, end + size * 0.55)
    if top == 'orb':
        parts.append(ball(f'{name}_orb', c, size, top_color))
    elif top == 'crystal':
        parts.append(lathe(f'{name}_crystal', [(0, end - size * 0.05), (size * 0.36, end + size * 0.5), (size * 0.36, end + size * 0.7), (0, end + size * 1.35)], color=top_color, segments=6))
    elif top == 'star':
        parts.append(star(f'{name}_star', (0, size * 0.14, end + size * 0.6), size * 0.7, size * 0.28, top_color))
    return hold(body, *parts, hand=hand)


def torso_at(f, z):
    """Width, depth and middle (front to back) of a creature()'s torso at a height."""
    rows = f['torso']
    if z <= rows[0][0]:
        return rows[0][1], rows[0][2], rows[0][4]
    for a, b in zip(rows, rows[1:]):
        if z <= b[0]:
            t = (z - a[0]) / max(1e-9, b[0] - a[0])
            return tuple(a[i] + (b[i] - a[i]) * t for i in (1, 2, 4))
    return rows[-1][1], rows[-1][2], rows[-1][4]


def double_eyes():
    """After the script: eyes of its own on a creature() that has eyes already. Only said, nothing is taken away."""
    names = list(dict.fromkeys(EYES))
    if names and any(s[3] > 0 for s in SKULLS.values()):
        say(f'{", ".join(names[:3])}{" and more" if len(names) > 3 else ""}: creature() already has eyes, so now there are two pairs. Leave these parts out and change its own in creature(): eyes= (size), eye_color=, pupil=, angry=. To make your own: give creature eyes=0 first')


def pose_of(bones):
    """Where every bone goes by the bend() lines, as rig() turns them."""
    at = {n: a for n, _, a, _, _ in bones}
    up = {n: p for n, p, _, _, _ in bones}
    M = {n: Matrix.Identity(4) for n in at}
    for n, front, out, turn_ in BENDS:
        if n not in M:
            continue
        s = 1 if n.startswith('left') else -1
        limb_, tail_ = n.startswith(('left', 'right')), n.startswith('tail')
        rx = math.radians(-front if limb_ else front)
        ry = 0 if tail_ else math.radians(-out * s if limb_ else out)
        rz = math.radians(-out if tail_ else 0) + math.radians(turn_ * (s if limb_ else 1))
        h = Matrix.Translation(M[n] @ at[n])
        D = h @ Matrix.Rotation(rz, 4, 'Z') @ Matrix.Rotation(ry, 4, 'Y') @ Matrix.Rotation(rx, 4, 'X') @ h.inverted()
        for k in M:
            q = k
            while q and q != n:
                q = up[q]
            if q == n:
                M[k] = D @ M[k]
    return M


def all_bounds(xs):
    b = [bounds(x) for x in xs]
    return Vector([min(q[0][i] for q in b) for i in range(3)]), Vector([max(q[1][i] for q in b) for i in range(3)])


def equip():
    """After the script and its poses: every held or worn thing goes to its place on the finished skin."""
    main = max((o for o in bpy.context.scene.objects if o.type == 'MESH' and not o.hide_render and not o.name.startswith('_')), key=lambda o: (bounds(o)[1] - bounds(o)[0]).length, default=None)
    if not HELD or main is None:
        return
    main = bake(main)
    for who, mine, bone, how, point in HELD:
        bones = JOINTS.get(who) or []
        b = next((x for x in bones if x[0] == bone), None)
        xs = []
        for o in mine:
            try:
                o.hide_render = False
                xs.append(bake(o))
            except ReferenceError:
                continue
        if not b or not xs:
            say(f'the {bone} is not there: a held thing was left out')
            continue
        H = max(max(q[2].z, q[3].z) for q in bones)
        M = pose_of(bones)[bone]
        lo, hi = all_bounds(xs)
        size, mid = hi - lo, (lo + hi) / 2
        k = 1.0
        if how == 'head':
            hc, hw, hd, r = SKULLS.get(who) or ((b[2] + b[3]) / 2, b[4] * 2, (b[3] - b[2]).length, 0)
            # The first part is the hat itself; a feather on it does not count for the width.
            l0, h0 = bounds(xs[0])
            # A ball as a helmet: only its upper half goes over the head.
            far = max(xs[0].data.vertices, key=lambda v: (v.co.x - (l0.x + h0.x) / 2) ** 2 + (v.co.y - (l0.y + h0.y) / 2) ** 2)
            if far.co.z > l0.z + (h0.z - l0.z) * 0.25:
                bm = bmesh.new()
                bm.from_mesh(xs[0].data)
                bmesh.ops.bisect_plane(bm, geom=bm.verts[:] + bm.edges[:] + bm.faces[:], plane_co=(0, 0, far.co.z - (h0.z - l0.z) * 0.06), plane_no=(0, 0, 1), clear_inner=True)
                bmesh.ops.holes_fill(bm, edges=[e for e in bm.edges if e.is_boundary], sides=0)
                bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
                bm.to_mesh(xs[0].data)
                bm.free()
                l0, h0 = bounds(xs[0])
            wide = max(h0.x - l0.x, 1e-6)
            if not hw * 0.9 <= wide <= hw * 1.7:
                k = hw * (1.12 if wide < hw else 1.5) / wide
            top = hc.z + hd / 2
            z = min(hc.z + hd * 0.17 + r * 0.9, hc.z + hd * 0.4)
            # Above the eyes where they really are: big ones, or eyes high on the head, come higher than that sum.
            eyes_ = [q for q in MEMO.get(main.get('hm_memo')) or [] if q['eye']]
            highest = hc.z + hd * 0.47
            z = max(z, min(max((p.z for q in eyes_ for p, _ in q['pts']), default=z) + 0.4, highest))
            # High enough that the head does not come through its top.
            z = max(z, top + hd * 0.05 - (h0.z - l0.z) * k)
            F = Matrix.Translation(Vector((0, hc.y + hd * 0.05, z))) @ Matrix.Scale(k, 4) @ Matrix.Translation(-Vector(((l0.x + h0.x) / 2, (l0.y + h0.y) / 2, l0.z)))
        elif how == 'as made':
            F = Matrix.Identity(4)
        else:
            side = 1 if bone.startswith('left') else -1
            axes = sorted(range(3), key=lambda i: size[i])
            flat = size[axes[0]] < size[axes[1]] * 0.4 and size[axes[1]] > size[axes[2]] * 0.55
            long_ = size[axes[2]]
            low, high = (0.24, 0.6) if flat else (0.22, 1.3)
            if long_ < H * low or long_ > H * high:
                k = H * ((0.36 if flat else 0.45) if long_ < H * low else high) / long_
                say(f'{xs[0].name} was {long_ / H:.0%} of the figure: made {long_ * k / H:.0%}')
            grip = M @ ((b[2] + b[3]) / 2)
            if flat:
                a = Vector((0, 0, 0))
                a[axes[0]] = {0: side, 1: -1, 2: 1}[axes[0]]
                to = (point or Vector((side * 0.35, -1, 0))).normalized()
                F = Matrix.Translation(grip + to * (b[4] * 0.55 + size[axes[0]] * k / 2)) @ a.rotation_difference(to).to_matrix().to_4x4() @ Matrix.Scale(k, 4) @ Matrix.Translation(-mid)
            else:
                i = axes[2]
                # The end with the handle goes in the hand, also when it was joined in; without a handle that is the low (or
                # left, or front) end. Measured against the rest: the haft of an axe is as long as the axe itself.
                g = grip_of(xs)
                end = 1 if g and g[0][i] - g[1][i] > size[i] * 0.05 else -1
                a = Vector((0, 0, 0))
                a[i] = -end
                at_ = mid.copy()
                at_[i] = (lo[i] if end < 0 else hi[i]) - end * size[i] * 0.12
                to = (point or Vector((side * 0.18, -0.5, 1))).normalized()
                floor = bounds(main)[0].z
                if point is None and (not g or 0.3 < (g[0][i] - lo[i]) / size[i] < 0.7) and long_ * k > H * 0.7 and 0.12 < (grip.z - floor) / (long_ * k) < 0.88:
                    # A long thing (a staff, a spear) stands on the ground beside the figure, the hand around its shaft.
                    at_[i] = lo[i] if end < 0 else hi[i]
                    shaft = [v.co for x in xs for v in x.data.vertices if abs(v.co[i] - at_[i]) < size[i] * 0.5]
                    for q in range(3):
                        if q != i and shaft:
                            at_[q] = (min(p[q] for p in shaft) + max(p[q] for p in shaft)) / 2
                    to, grip = Vector((0, 0, 1)), Vector((grip.x, grip.y, floor))
                F = Matrix.Translation(grip) @ a.rotation_difference(to).to_matrix().to_4x4() @ Matrix.Scale(k, 4) @ Matrix.Translation(-at_)
        # In the hand as it will stand; put back to where that hand is before the pose.
        for x in xs:
            place(x, (M.inverted() if how == 'hand' else Matrix.Identity(4)) @ F)
        if how == 'head':
            # A brim in front of the eyes goes up as far as the hat still sits on the head.
            trees = [tree_of(x) for x in xs]
            share, up = max((covered(q['pts'], trees, q['size'])[:2] for q in eyes_), default=(0, 0))
            up = min(up, highest - z)
            if share > 0.1 and up > 0.2:
                for x in xs:
                    place(x, Matrix.Translation((0, 0, up)))
                z += up
                say(f'{base_name(xs[0])} covered {share:.0%} of the eyes: code lifted it {up:.1f} mm')
        # A feather just above the hat, a shield just off the fist: moved until it touches (nothing floats in a print).
        attach([main] + xs)
        if how == 'head':
            tuck(main, xs, all_bounds(xs)[0].z)
        show_details([main] + xs)
        memorize(main, recall([main]) + recall(xs))
        for x in xs:
            GEAR.append((tree_of(x), bone))
        pour(main, xs)
        for x in xs:
            drop(x)
    HELD.clear()


def skin_weights(co, edges, bones):
    """How much each bone moves each point: near a bone (measured in its own thickness) counts, evened out over the skin."""
    w = np.empty((len(co), len(bones)), 'f')
    for i, (_, _, a, b, rad) in enumerate(bones):
        a, d = np.array(a, 'f'), np.array(b - a, 'f')
        u = np.clip((co - a) @ d / max(1e-9, float(d @ d)), 0, 1)
        w[:, i] = 1 / np.maximum(np.linalg.norm(co - a - u[:, None] * d, axis=1) / max(rad, 1e-6), 0.25) ** 8
    w /= w.sum(1, keepdims=True)
    n = np.bincount(edges.ravel(), minlength=len(co)).astype('f')[:, None]
    for _ in range(12):
        near = np.zeros_like(w)
        for i in range(w.shape[1]):
            near[:, i] = np.bincount(edges[:, 0], w[edges[:, 1], i], len(co)) + np.bincount(edges[:, 1], w[edges[:, 0], i], len(co))
        w = np.where(n > 0, 0.5 * w + 0.5 * near / np.maximum(n, 1), w)
    w[w < 0.02] = 0
    return w / w.sum(1, keepdims=True)


def rig(objs, src):
    """A real skeleton in every creature(): bones you grab and turn in Blender's Pose Mode. Returns the bone names."""
    apart = {w for m in re.findall(r'#\s*separate\s*:\s*([^\n]+)', src) for w in re.findall(r'\w+', m)}
    skins = [o for o in objs if o.name.split('.')[0] not in apart]
    if not JOINTS or not skins:
        return []
    k = OPTS.get('scaled', 1)
    rigs = []
    for name, bones in JOINTS.items():
        bones = [(n, up, a * k, b * k, rad * k) for n, up, a, b, rad in bones]
        arm = bpy.data.objects.new(f'{name}_skeleton', bpy.data.armatures.new(f'{name}_skeleton'))
        bpy.context.scene.collection.objects.link(arm)
        bpy.context.view_layer.objects.active = arm
        bpy.ops.object.mode_set(mode='EDIT')
        for n, up, a, b, _ in bones:
            e = arm.data.edit_bones.new(n)
            e.head, e.tail = a, b
            e.align_roll(Vector((0, -1, 0.01)))
            if up:
                e.parent = arm.data.edit_bones[up]
                e.use_connect = (e.head - e.parent.tail).length < 1e-4
        bpy.ops.object.mode_set(mode='OBJECT')
        arm.show_in_front = True
        for b in arm.pose.bones:
            b.rotation_mode = 'XYZ'
        rigs.append((arm, bones, sum((b[2] for b in bones), Vector()) / len(bones)))
    for o in skins:
        lo, hi = bounds(o)
        arm, bones, _ = min(rigs, key=lambda x: (x[2] - (lo + hi) / 2).length)
        co = triangles(o.data)[0]
        ed = np.empty(len(o.data.edges) * 2, 'i')
        o.data.edges.foreach_get('vertices', ed)
        w = skin_weights(co, ed.reshape(-1, 2), bones)
        stiff = STIFF.get(arm.name.removesuffix('_skeleton'))
        if stiff:
            chest = [b[0] for b in bones].index('chest')
            for i, p in enumerate(co):
                q = Vector((p / k).tolist())
                if any(t.find_nearest(q, 0.05)[0] is not None for t in stiff):
                    w[i] = 0
                    w[i, chest] = 1
        for skin, bone in GEAR:
            j = next((i for i, b in enumerate(bones) if b[0] == bone), None)
            if j is not None:
                for i, p in enumerate(co):
                    if skin.find_nearest(Vector((p / k).tolist()), 0.02)[0] is not None:
                        w[i] = 0
                        w[i, j] = 1
        w = np.round(w * 50).astype('i')
        for i, b in enumerate(bones):
            g = o.vertex_groups.new(name=b[0])
            for step in np.unique(w[:, i]):
                if step:
                    g.add(np.nonzero(w[:, i] == step)[0].tolist(), step / 50, 'REPLACE')
        o.parent = arm
        o.modifiers.new('skeleton', 'ARMATURE').object = arm
    bpy.context.view_layer.update()
    arm, bones, _ = rigs[-1]
    for n, front, out, turn in BENDS:
        b = arm.pose.bones[n]
        s = 1 if n.startswith('left') else -1
        limb_ = n.startswith(('left', 'right'))
        tail_ = n.startswith('tail')
        rx = math.radians(-front if limb_ else front)
        ry = 0 if tail_ else math.radians(-out * s if limb_ else out)
        rz = math.radians(-out if tail_ else 0) + math.radians(turn * (s if limb_ else 1))
        at = Matrix.Translation(b.head)
        b.matrix = at @ Matrix.Rotation(rz, 4, 'Z') @ Matrix.Rotation(ry, 4, 'Y') @ Matrix.Rotation(rx, 4, 'X') @ at.inverted() @ b.matrix
        bpy.context.view_layer.update()
    return [b[0] for b in bones]


def posed(objs, fit=None):
    """The figure as it stands now, as plain closed shapes for printing; feet or tail that went under the ground lift it up."""
    dg = bpy.context.evaluated_depsgraph_get()
    out = []
    for o in objs:
        n = bpy.data.objects.new(f'{o.name}_posed', bpy.data.meshes.new_from_object(o.evaluated_get(dg), depsgraph=dg))
        bpy.context.scene.collection.objects.link(n)
        out.append(n)
    low = min(bounds(o)[0].z for o in out)
    for o in out:
        o.data.transform(Matrix.Translation((0, 0, -low)))
    # An arm up or a leg out changes the size: the asked one stays exact, for the skeleton too.
    for side, mm in (fit or {}).items():
        i = {'width': 0, 'depth': 1, 'height': 2}.get(side)
        k = mm / max(1e-6, max(bounds(o)[1][i] for o in out) - min(bounds(o)[0][i] for o in out))
        for o in out:
            o.data.transform(Matrix.Scale(k, 4))
        for a in {o.parent for o in objs if o.parent}:
            a.scale = (k, k, k)
        break
    for o, n in zip(objs, out):
        o.hide_render = True
        o.hide_set(True)
    return out


def whole_body(src):
    """After the script: a creature never blended is blended, and a part that touches it but was left out of the blend goes on it."""
    if not BODIES:
        return
    apart = {w for m in re.findall(r'#\s*separate\s*:\s*([^\n]+)', src) for w in re.findall(r'\w+', m)} | {j[k].split('.')[0] for j in MOVES for k in ('name', 'pin') if j[k]}
    seen = lambda: [o for o in bpy.context.scene.objects if o.type == 'MESH' and len(o.data.polygons) and not o.name.startswith('_') and not o.hide_render and o.name.split('.')[0] not in apart]
    left = [o for o in seen() if any(o.name in names for names in BODIES.values())]
    if left:
        blend(next(iter(BODIES)), *left)
    xs = sorted(seen(), key=lambda o: -(bounds(o)[1] - bounds(o)[0]).length)
    if len(xs) < 2:
        return
    main = bake(xs[0])
    tree = tree_of(main)
    loose = [bake(o) for o in xs[1:]]
    loose = [o for o in loose if tree.overlap(tree_of(o)) or is_inside(o.data.vertices[0].co, tree)]
    if loose:
        names = ', '.join(o.name for o in loose[:5])
        set_on(main, loose)
        memorize(main, recall([main]) + recall(loose))
        for o in loose:
            drop(o)
        say(f'{names} was not in the blend: put on {main.name}')


def creature(name='body', *args, **given):
    """A whole standing figure. A made-up option name is understood or left out with a note, never the end of the build."""
    known = creature_body.__code__.co_varnames[:creature_body.__code__.co_argcount]
    use, left = {k: v for k, v in given.items() if k in known}, []
    for k, v in given.items():
        if k in known:
            continue
        to = CREATURE_WORDS.get(k)
        # The words for the plates win over the belly colour; any other option given under its own name stays.
        if to and (to not in given or to == 'belly_color'):
            use[to] = v
        elif not to:
            left.append(k)
    # R304: pupil=0.4 ended seven builds in a row with "'float' object is not iterable", which names no option.
    for k in [k for k, v in use.items() if ('color' in k or k == 'pupil') and isinstance(v, (int, float))]:
        say(f'creature(): {k} is a colour ("black", "#ff8800"), not {use.pop(k)!r}: its own colour was used')
    if left:
        say(f'creature() has no option {", ".join(left)}: left out. Make it with a part of its own, placed with on(), if it matters')
    if isinstance(use.get('horns'), int) and use['horns'] >= 1:  # horns=2: how many, not how long
        if use['horns'] >= 2:
            use['horns'] = use.pop('horn', None) or 0.15
        else:
            use['horn'] = use.pop('horns') and (use.get('horn') or 0.15)
    elif use.get('horn') and not use.get('horns'):
        say('creature(): horn= makes ONE horn in the middle of the head. For two horns, left and right: horns=')
    # A knee or elbow has no room in a short, thick limb: the figure is built for the joints its own script asks for.
    changed = []
    for limb_, bone, long_, thick_, l0, t0, need_l, need_t in (('legs', 'shin', 'legs', 'leg_thick', 0.24, 0.20, 0.34, 0.13), ('arms', 'forearm', 'arms', 'arm_thick', 0.34, 0.12, 0.40, 0.09)):
        if any(bone in j for j in OPTS.get('jointed', ())):
            if num(use.get(long_, l0), long_) < need_l or num(use.get(thick_, t0), thick_) > need_t:
                use[long_], use[thick_] = max(need_l, use.get(long_, l0)), min(need_t, use.get(thick_, t0))
                changed.append(f'{long_}={use[long_]}, {thick_}={use[thick_]}')
    if any(j.endswith(('arm', 'forearm')) for j in OPTS.get('jointed', ())) and use.get('pose') != 'out':
        use['pose'] = 'out'
        changed.append('pose="out"')
    if changed:
        say(f'creature(): built with {", ".join(changed)}, so the joints of this script have room to move')
    if isinstance(name, (int, float)):
        name, args = 'body', (name, *args)
    # The same figure written twice in one script (a second thought): only the last one counts.
    old = BODIES.pop(str(name), [])
    for n in old:
        if bpy.data.objects.get(n):
            drop(bpy.data.objects[n])
    before = set(bpy.data.objects.keys())
    OPTS['figure'] = True  # its own eyes are not "made by the script"
    body = creature_body(name, *args, **{k: v for k, v in use.items() if v is not None})
    OPTS['figure'] = False
    FIGS[str(name)]['body'] = body
    BODIES[str(name)] = [n for n in bpy.data.objects.keys() if n not in before]
    return body


def creature_body(name='body', height=100, color='grey', belly_color=None, head=0.28, head_width=1.0, neck=0.03, shoulders=0.40, belly=0.46,
             depth=0.85, legs=0.24, leg_thick=0.20, feet=0.22, arms=0.34, arm_thick=0.12, pose='ready', tail=0.0, tail_thick=0.17, tail_up=0.25,
             snout=0.0, snout_width=0.62, mouth=True, smile=0.25, ears=0.0, ear_width=0.5, ear_out=0.6, ear_color=None, horn=0.0, horns=0.0, horn_color='cream',
             spikes=0, spike_size=0.08, spike_color=None, belly_plates=0, claws=0, toes=0, claw_size=0.05, claw_color='white', toe_size=0.0, stance=1.0, teeth=0,
             eyes=0.045, eye_color='white', pupil='black', angry=False, lean=0.0, eyes_up=0.0, mouth_width=0.62):
    """A whole standing figure (monster, animal on two legs, character) with every part joined. Sizes are shares of height."""
    H = num(height, 'height')
    if H <= 0:
        raise ModelError('creature: height must be above 0')
    lim = lambda v, a, b, what: max(a, min(b, num(v, what)))
    pose = str(pose).lower()
    if pose not in CREATURE_POSES:
        raise ModelError(f'creature: pose is one of {", ".join(CREATURE_POSES)}')
    hd = lim(head, 0.12, 0.6, 'head') * H
    hw = hd * lim(head_width, 0.6, 1.8, 'head_width')
    nk = lim(neck, 0, 0.35, 'neck') * H
    sh, be = lim(shoulders, 0.12, 0.9, 'shoulders') * H, lim(belly, 0.12, 0.95, 'belly') * H
    dp = lim(depth, 0.5, 1.3, 'depth')
    lg = lim(legs, 0.08, 0.55, 'legs') * H
    lt = lim(leg_thick, 0.05, 0.4, 'leg_thick') * H
    ft = lim(feet, 0.08, 0.45, 'feet') * H
    al, at_ = lim(arms, 0.1, 0.7, 'arms') * H, lim(arm_thick, 0.04, 0.3, 'arm_thick') * H
    ln = lim(lean, -0.2, 0.3, 'lean') * H
    skin, light = color, belly_color or color
    out = Body()

    def put(key, part):
        setattr(out, key, part)
        for x in flat_list([part]):
            x['hm_quiet'] = 1
            out.append(x)
        return part

    top = max(lg + 0.15 * H, H - hd * 0.88 - nk)
    hip = lg * 0.78
    span = top - hip
    y = lambda t: -ln * t
    torso = put('torso', loft(f'{name}_torso', [
        (hip - be * 0.06, be * 0.62, be * 0.62 * dp, 0, 0), (hip + span * 0.18, be * 0.94, be * 0.92 * dp, 0, y(0.18)), (hip + span * 0.38, be, be * dp, 0, y(0.38)),
        (hip + span * 0.64, (be + sh) / 2, (be * 0.52 + sh * 0.40) * dp, 0, y(0.64)), (hip + span * 0.86, sh * 0.92, sh * 0.78 * dp, 0, y(0.86)),
        (top + hd * 0.05, max(sh * 0.55, hw * 0.45), max(sh * 0.5, hd * 0.42) * dp, 0, y(1))], skin))
    hc = Vector((0, -ln - hd * 0.06, H - hd / 2))
    put('neck', limb(f'{name}_neck', [(0, -ln, top - sh * 0.12), hc], [max(sh * 0.27, hw * 0.24), hw * 0.30], skin))
    skull = put('head', ball(f'{name}_head', hc, (hw, hd * 1.02, hd), skin))
    SKULLS[str(name)] = (hc.copy(), hw, hd, lim(eyes, 0, 0.15, 'eyes') * H)
    FIGS[str(name)] = {'height': H, 'head': (hc.copy(), hw, hd), 'top': hip + span * 0.9, 'shoulder_out': sh * 0.40 + at_ * 0.7, 'torso': [
        (hip - be * 0.06, be * 0.62, be * 0.62 * dp, 0, 0), (hip + span * 0.18, be * 0.94, be * 0.92 * dp, 0, y(0.18)), (hip + span * 0.38, be, be * dp, 0, y(0.38)),
        (hip + span * 0.64, (be + sh) / 2, (be * 0.52 + sh * 0.40) * dp, 0, y(0.64)), (hip + span * 0.86, sh * 0.92, sh * 0.78 * dp, 0, y(0.86)),
        (top + hd * 0.05, max(sh * 0.55, hw * 0.45), max(sh * 0.5, hd * 0.42) * dp, 0, y(1))]}
    # A hat comes on this head: no horns through it, ears out to the side under the brim, eyes below it.
    worn = OPTS.get('worn')
    if worn and (num(horn, 'horn') > 0 or num(horns, 'horns') > 0):
        say('the horns of creature() were left out: they would come through what it wears on its head. To have both, make the horns as parts on the hat with on(hat, …) and give them to wear() too')
        horn = horns = 0
    if worn and num(ears, 'ears') > 0:
        ear_out = max(1.6, num(ear_out, 'ear_out'))
    face = skull
    if num(snout, 'snout') > 0:
        sl, sw = lim(snout, 0.02, 0.5, 'snout') * H, hw * lim(snout_width, 0.25, 1.1, 'snout_width')
        f = hc.y - hd * 0.36
        z = hc.z - hd * 0.16
        # A muzzle: broad at the cheeks, rounded at the nose, its underside level with the chin.
        face = put('snout', loft(f'{name}_snout', [
            (f - sl, sw * 0.52, hd * 0.26, 0, z), (f - sl * 0.82, sw * 0.80, hd * 0.41, 0, z), (f - sl * 0.35, sw * 0.97, hd * 0.53, 0, z + hd * 0.01),
            (f + hd * 0.12, sw * 1.05, hd * 0.62, 0, z + hd * 0.03)], skin, axis='y', round=2.3))
        for sx in (1, -1):
            nose = on(face, (0, -1, 0), at=(sx * sw * 0.17, f - sl * 0.8, z + hd * 0.10))
            out.append(ball(f'{name}_nostril', nose, hd * 0.05, 'black'))
    r = lim(eyes, 0, 0.15, 'eyes') * H
    if r > 0:
        # eyes_up: from the middle of the face (0) to bulging on top of the head, like a frog (1).
        high = min(lim(eyes_up, 0, 1, 'eyes_up'), 0.35 if worn else 1)
        ex = max(hw * (0.25 + 0.05 * high), r * 1.05)
        ez = hc.z + hd * (0.17 + 0.25 * high)
        if worn:
            ez = max(hc.z + hd * 0.02, min(ez, hc.z + hd * 0.44 - r))
        put('eyes', eye(f'{name}_eye', (ex, hc.y - hd * (0.42 - 0.2 * high), ez), r, eye_color, pupil, look=(0.22, -1, 0), on=skull, lid=None if not angry else skin))
        if high > 0.05:
            a, b = bounds(out.eyes[0])
            c = (a + b) / 2
            bump = ball(f'{name}_bump', (c.x, c.y + r * 0.6, c.z - r * 0.15), (r * 2.5, r * 2.5, r * 2.4), skin)
            put('eye_bumps', [bump, mirror(bump)])
        elif not angry:
            for x in out.eyes:
                move(x, (0, r * 0.45, 0))
        if angry:
            # A heavy brow, low at the nose: the look of a fighter.
            a, b = on(skull, (0.10, -1, 0.30)), on(skull, (0.62, -0.75, 0.62))
            put('brow', limb(f"{name}_brow", [a, (a + b) * 0.5 + Vector((0, -r * 0.35, r * 0.1)), b], [r * 0.42, r * 0.55, r * 0.35], skin, both=True))
    if mouth:
        w = hw * 0.62 if face is skull else hw * lim(snout_width, 0.25, 1.1, 'snout_width') * 0.98
        lo, hi = bounds(face)
        zz = hc.z - hd * (0.24 if face is skull else 0.25)
        pts = []
        for k in (-1, -0.8, -0.5, 0, 0.5, 0.8, 1):
            a = k * math.radians((48 if face is skull else 100) * lim(mouth_width, 0.2, 1.1, 'mouth_width') / 0.62)
            mid = Vector((0, hc.y if face is skull else lo.y + (hi.y - lo.y) * 0.55, zz + hd * 0.28 * lim(smile, -0.6, 1, 'smile') * (k * k)))
            hit, _ = skin_point(face, mid, Vector((math.sin(a), -math.cos(a), 0)))
            pts.append(hit)
        line = limb(f'{name}_mouth', pts, [hd * 0.018, hd * 0.03, hd * 0.034, hd * 0.034, hd * 0.034, hd * 0.03, hd * 0.018], '#2a1a24')
        line['hm_groove'] = 1
        put('mouth', line)
        # Fangs along the lower lip, pointing up out of the mouth line.
        nt_ = int(lim(teeth, 0, 12, 'teeth'))
        if nt_:
            row = []
            size = hd * 0.13
            for q in resample(pts[1:-1], nt_):
                back = Vector((q.x - 0, q.y - (hc.y if face is skull else (lo.y + hi.y) / 2), 0)).normalized()
                base_ = q - back * size * 0.10 - Vector((0, 0, size * 0.50))
                row.append(cone(f'{name}_tooth', base_, base_ + Vector((0, 0, size)) + back * size * 0.12, size * 0.26, 0, 'white'))
            put('teeth', row)
    if num(ears, 'ears') > 0:
        el = lim(ears, 0.02, 0.6, 'ears') * H
        ew = el * lim(ear_width, 0.15, 1.2, 'ear_width')
        eo = lim(ear_out, 0, 2, 'ear_out')
        way = Vector((eo, 0.18, 1 - 1.7 * max(0, eo - 1))).normalized()
        root = on(skull, (0.62 + 0.3 * max(0, eo - 1), 0.12, 0.12 if worn else 0.78)) - way * el * 0.12
        u = Vector((0, 1, 0)).cross(way).normalized()
        # Flat to the front: an ear is a leaf, not a stick; the inner side has its own colour.
        def leaf(nm, wide, thick, start, end, fwd, c):
            rows = [(0.0, 0.55), (0.2, 0.86), (0.42, 1.0), (0.65, 0.84), (0.85, 0.45), (1.0, 0.0)]
            rings = []
            for t, w_ in rows:
                p = root + way * el * (start + (end - start) * t) + Vector((0, fwd + el * 0.10 * t * t, 0))
                rings.append(sec_ring(p, (u, Vector((0, 1, 0))), wide * w_, thick * max(w_, 0.35) if w_ else 0, 2, 28))
            return grid_solid(rings, nm, c)
        ear = [leaf(f'{name}_ear', ew, max(el * 0.16, H * 0.018), 0, 1, 0, skin)]
        put('ears', ear + [mirror(e) for e in ear])
        if ear_color:
            inner = leaf(f'{name}_ear_in', ew * 0.68, max(el * 0.12, H * 0.014), 0.16, 0.90, -max(el * 0.075, H * 0.011), ear_color)
            put('ears_in', [inner, mirror(inner)])
    if num(horn, 'horn') > 0:
        L = lim(horn, 0.02, 0.6, 'horn') * H
        d = Vector((0, -0.62, 1)).normalized()
        p = on(skull, (0, -0.55, 0.84))
        put('horn', limb(f'{name}_horn', [p - d * L * 0.12, p + d * L * 0.5 + Vector((0, -L * 0.03, 0)), p + d * L], [L * 0.20, L * 0.125, 0.02], horn_color))
    if num(horns, 'horns') > 0:
        L = lim(horns, 0.02, 0.6, 'horns') * H
        d = Vector((0.75, 0.15, 0.8)).normalized()
        p = on(skull, (0.55, -0.05, 0.85))
        put('horns', limb(f'{name}_horns', [p - d * L * 0.12, p + d * L * 0.5 + Vector((L * 0.08, 0, 0)), p + d * L + Vector((-L * 0.02, 0, L * 0.16))], [L * 0.16, L * 0.11, 0.02], horn_color, both=True))
    # Arms: from inside the shoulder, elbow out, hand where the pose wants it.
    s = Vector((sh * 0.40, y(0.86), hip + span * 0.84))
    elbow, hand = {
        'ready': ((0.42, -0.10, -0.42), (0.40, -0.55, -0.38)),
        'down': ((0.26, 0.02, -0.52), (0.30, -0.10, -1.0)),
        'forward': ((0.24, -0.30, -0.40), (0.12, -0.92, -0.30)),
        'up': ((0.55, -0.05, -0.08), (0.62, -0.18, 0.46)),
        'out': ((0.52, -0.02, -0.14), (1.0, -0.10, -0.20)),
    }[pose]
    e, h = s + Vector(elbow) * al, s + Vector(hand) * al
    ar = at_ / 2
    put('shoulder', ball(f'{name}_shoulder', s + Vector((-ar * 0.15, 0, -ar * 0.1)), (at_ * 1.4, at_ * 1.35, at_ * 1.45), skin))
    out.append(mirror(out.shoulder))
    put('arms', limb(f'{name}_arm', [s, e, h], [ar * 1.15, ar * 0.98, ar * 0.86], skin, both=True))
    way = (h - e).normalized()
    fist = oriented_ball(f'{name}_hand', h + way * ar * 0.55, (at_ * 1.12, at_ * 0.95, at_ * 1.2), frame_of(way.orthogonal(), way), skin)
    put('hands', [fist, mirror(fist)])
    cs = lim(claw_size, 0.005, 0.2, 'claw_size') * H
    if num(claws, 'claws') > 0:
        put('claws', globals()['claws'](f'{name}_claw', h + way * at_ * 0.70, way, claws, cs + at_ * 0.2, max(cs * 0.27, at_ * 0.13), 30, claw_color, curl=30))
    # Legs: a big thigh that starts in the hips, the foot flat on the ground.
    lr = lt / 2
    wide = lim(stance, 0.8, 1.8, 'stance')
    lx = max(be * 0.30, lr * 1.02)
    fx = lx * wide
    put('legs', limb(f'{name}_leg', [(lx * 0.86, lt * 0.05, hip + lg * 0.16), (lx * 1.12 + (fx - lx) * 0.75, -lt * (0.18 + 0.35 * max(0, wide - 1)), lg * 0.55), (fx * 1.10, lt * 0.02, max(ft * 0.16, lg * 0.16, lr * 0.80))], [lr * 1.16, lr * 1.02, lr * 0.74], skin, both=True))
    # Where the bones go (left = the figure's own left, +x), with how thick the body is there.
    knee = Vector((lx * 1.12 + (fx - lx) * 0.75, -lt * (0.18 + 0.35 * max(0, wide - 1)), lg * 0.55))
    ankle = Vector((fx * 1.10, lt * 0.02, max(ft * 0.16, lg * 0.16)))
    waist, breast = Vector((0, y(0.45), hip + span * 0.45)), Vector((0, y(0.9), hip + span * 0.92))
    J = JOINTS[str(name)] = [
        ('hips', None, Vector((0, 0, hip)), waist, be * 0.5), ('chest', 'hips', waist, breast, (be + sh) * 0.24),
        ('neck', 'chest', breast, Vector((0, hc.y, hc.z - hd * 0.32)), hw * 0.30), ('head', 'neck', Vector((0, hc.y, hc.z - hd * 0.32)), Vector((0, hc.y, H)), hw * 0.5)]
    for sd, sx in (('left', 1), ('right', -1)):
        f = lambda v: Vector((v.x * sx, v.y, v.z))
        J += [(f'{sd}_arm', 'chest', f(s), f(e), at_ * 0.62), (f'{sd}_forearm', f'{sd}_arm', f(e), f(h), at_ * 0.5), (f'{sd}_hand', f'{sd}_forearm', f(h), f(h + way * at_ * 1.1), at_ * 0.6),
              (f'{sd}_leg', 'hips', f(Vector((lx * 0.86, lt * 0.05, hip + lg * 0.10))), f(knee), lt * 0.55), (f'{sd}_shin', f'{sd}_leg', f(knee), f(ankle), lt * 0.5),
              (f'{sd}_foot', f'{sd}_shin', f(ankle), f(Vector((fx * 1.12, -ft * 0.65, ft * 0.12))), ft * 0.36)]
    fw = max(ft * 0.72, lt * 0.8)
    foot = loft(f'{name}_foot', [(0, fw * 0.96, ft, fx * 1.12, -ft * 0.20), (ft * 0.12, fw, ft * 1.03, fx * 1.12, -ft * 0.20), (ft * 0.28, fw * 0.86, ft * 0.8, fx * 1.12, -ft * 0.13), (ft * 0.42, fw * 0.56, ft * 0.46, fx * 1.11, -ft * 0.02)], skin)
    put('feet', [foot, mirror(foot)])
    if num(toes, 'toes') > 0:
        n = int(lim(toes, 1, 5, 'toes'))
        ts = []
        cs = lim(toe_size, 0.005, 0.25, 'toe_size') * H if num(toe_size, 'toe_size') > 0 else cs
        for i in range(n):
            k = (i - (n - 1) / 2) / max(1, (n - 1) / 2) if n > 1 else 0
            p = Vector((fx * 1.12 + k * fw * 0.31, -ft * (0.66 - 0.09 * abs(k)), cs * 0.42))
            ts.append(limb(f'{name}_toe', [p, p + Vector((k * cs * 0.15, -cs * 0.55, cs * 0.06)), p + Vector((k * cs * 0.25, -cs * 1.0, -cs * 0.16))], [cs * 0.36, cs * 0.29, 0.02], claw_color))
        put('toes', ts + [mirror(t) for t in ts])
    tl = lim(tail, 0, 1.2, 'tail') * H
    if tl > 0:
        tr = lim(tail_thick, 0.02, 0.4, 'tail_thick') * H / 2
        up = lim(tail_up, -0.2, 1, 'tail_up')
        z0 = hip + span * 0.10
        yb = be * dp * 0.30
        low = max(tr * 1.0, z0 - lg * 0.55)
        put('tail', limb(f'{name}_tail', [(0, yb, z0), (0, yb + tl * 0.34, low), (tl * 0.05, yb + tl * 0.68, max(tr * 0.62, low * 0.8 + tl * up * 0.16)), (tl * 0.10, yb + tl, max(tr * 0.2, low * 0.7 + tl * up * 0.5))], [tr * 1.25, tr * 0.92, tr * 0.55, 0.05], skin))
        mids = [Vector((0, yb, z0)), Vector((0, yb + tl * 0.34, low)), Vector((tl * 0.05, yb + tl * 0.68, max(tr * 0.62, low * 0.8 + tl * up * 0.16))), Vector((tl * 0.10, yb + tl, max(tr * 0.2, low * 0.7 + tl * up * 0.5)))]
        for i, nm in enumerate(('tail', 'tail_mid', 'tail_tip')):
            JOINTS[str(name)].append((nm, ('hips', 'tail', 'tail_mid')[i], mids[i], mids[i + 1], tr * (1.0, 0.8, 0.6)[i]))
        # Where a flame, a ball or a brush goes.
        out.tail_tip = P(Vector((tl * 0.09, yb + tl * 0.95, max(tr * 0.2, low * 0.7 + tl * up * 0.5))))
    if light != skin or num(belly_plates, 'belly_plates') > 0:
        n = int(lim(belly_plates, 0, 9, 'belly_plates'))
        a, b = Vector((0, 0, hip + span * 0.10)), Vector((0, 0, hip + span * 0.80))
        if n:
            put('belly', plates(f'{name}_belly', a, b, n, (be * 0.60, sh * 0.52), H * 0.045, light, on=torso, overlap=1.35))
        else:
            c, nrm = skin_point(torso, (a + b) / 2, Vector((0, -1, 0)))
            put('belly', oriented_ball(f"{name}_belly", c + Vector((0, be * dp * 0.20, 0)), (be * 0.72, be * dp * 0.52, span * 0.86), frame_of(Vector((0, -1, 0.05))), light))
    n = int(lim(spikes, 0, 14, 'spikes'))
    if n:
        L = lim(spike_size, 0.02, 0.3, 'spike_size') * H
        row = []
        nt = 0 if not tl else max(1, round(n * 0.35))
        maker = globals()['spikes']
        # R332: a spike on the neck joins the two sides of a head that turns: then the row starts on the back.
        first = top - span * (0.30 if HEAD_TURNS else 0.04)
        row += maker(f'{name}_spike', [(0, 0, first), (0, 0, hip + span * 0.30)], max(1, n - nt), (L, L * 0.85), L * 0.36, spike_color or horn_color, on=torso, toward=(0, 1, 0.15), lean=(0, 0, 0.45))
        if nt:
            row += maker(f'{name}_tailspike', [(0, yb + tl * 0.25, 0), (tl * 0.05, yb + tl * 0.66, 0)], nt, (L * 0.75, L * 0.45), L * 0.27, spike_color or horn_color, on=out.tail, toward=(0, 0, 1), lean=(0, 0.35, 0))
        put('spikes', row)
    return out


def smooth(part, levels=1):
    """Rounds a part off (subdivision): good for a boxy loft or a low blockout; levels 1 to 3."""
    o = bake(obj(part))
    lv = int(max(1, min(3, num(levels, 'levels'))))
    if len(o.data.polygons) * 4 ** lv > 1_500_000:
        raise ModelError(f'smooth: {o.name} is too fine for {lv} levels: use levels=1 or smooth before blend')
    m = o.modifiers.new('sub', 'SUBSURF')
    m.levels = m.render_levels = lv
    bake(o)
    soften(o, 60)
    return o


def profile_of(objs, bands=10):
    """Width and depth per slice of the height (from the points of the skin), for the tool result and earlier()."""
    co = np.concatenate([triangles(o.data)[0] for o in objs]) if objs else np.zeros((0, 3))
    if not len(co):
        return []
    z0, z1 = float(co[:, 2].min()), float(co[:, 2].max())
    out = []
    last = None
    for i in range(bands):
        a, b = z0 + (z1 - z0) * i / bands, z0 + (z1 - z0) * (i + 1) / bands
        s = co[(co[:, 2] >= a) & (co[:, 2] <= b)]
        if len(s):
            last = {'from': round(i / bands, 3), 'to': round((i + 1) / bands, 3), 'x': [round(float(s[:, 0].min()), 1), round(float(s[:, 0].max()), 1)], 'y': [round(float(s[:, 1].min()), 1), round(float(s[:, 1].max()), 1)]}
            out.append(last)
        elif last:
            out.append({**last, 'from': round(i / bands, 3), 'to': round((i + 1) / bands, 3)})
    return out


def profile_words(prof, height):
    return '; '.join(f"{int(p['from'] * 100)}-{int(p['to'] * 100)}%: {p['x'][1] - p['x'][0]:.0f} wide x {p['y'][1] - p['y'][0]:.0f} deep" for p in prof) + f' (height {height:.0f} mm)'


def lightness(o):
    c = o.data.materials[0].diffuse_color if o.data.materials and o.data.materials[0] else (*DEFAULT_COLOUR, 1)
    return 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]


MASCOT_POSES = {  # elbow and hand from the shoulder: sideways, front to back, up; as shares of the arm
    'down': ((0.36, 0, -0.38), (0.44, -0.12, -0.86)), 'out': ((0.5, 0, -0.12), (1.0, -0.05, 0.02)), 'up': ((0.5, 0, 0.02), (0.72, -0.05, 0.62)), 'hips': ((0.62, 0.05, -0.3), (0.22, -0.2, -0.66)),
}


corner_low = lambda vs: Vector([min(v[i] for v in vs) for i in range(3)])
corner_high = lambda vs: Vector([max(v[i] for v in vs) for i in range(3)])


def mascot(name, thing, face_on=None, color=None, glove='white', shoe='red', pose='down', arms=0.5, legs=0.32, thick=0.055, feet=0.3, hands=0.2, eyes=0.11, eye_color=None, pupil=None, line=None, smile=0.5, face=True):
    """A thing that came alive: thing (a part, or a list of parts, built standing on z = 0) gets a face, two arms with gloves and two legs with shoes, all joined."""
    given = thing if isinstance(thing, (list, tuple)) else [thing]
    gone = [x for x in given if id(x) in EATEN]
    if gone:
        say(f'{", ".join(EATEN[id(x)][1] for x in gone)}: already joined into the thing, so not added twice')
    xs = [bake(x) for x in flat_list([[x for x in given if id(x) not in EATEN]])]
    # The face goes on the screen: also when that was joined into the thing before, or when face_on is the whole thing.
    screen = EATEN[id(face_on)] if id(face_on) in EATEN else None
    if face_on is not None and screen is None:
        front = bake(obj(face_on, 'mascot: face_on'))
        if front not in xs:
            xs.append(front)
    if not xs:
        raise ModelError('mascot(name, thing): thing is the part (or the list of parts) that gets a face, arms and legs')
    twins(xs)
    main = max(xs, key=lambda o: math.prod(max(0.01, v) for v in bounds(o)[1] - bounds(o)[0]))
    if len(xs) > 1:
        attach(xs)
    if face_on is None or screen:
        front = main
    if front is main and not screen:
        is_screen = lambda n: re.search(r'(^|_)(screen|display|crt|scherm|dial|face)(_|\d|$)', n.split('.')[0].lower())
        own = [x for x in xs if x is not main and is_screen(x.name)]
        a, b = bounds(main)
        inside = [e for e in EATEN.values() if is_screen(e[1]) and all(e[2][i] >= a[i] - 5 and e[3][i] <= b[i] + 5 for i in (0, 2))]
        if len(own) == 1:
            front = own[0]
            say(f'the face is on {front.name}')
        elif not own and len(inside) == 1:
            screen = inside[0]
            say(f'the face is on {screen[1]}')
    share = lambda v, what, a, b: max(a, min(b, num(v, what)))
    lo, hi = bounds(main)
    size = hi - lo
    H, S = size.z, (size.x + size.z) / 2
    f, r = share(feet, 'feet', 0.1, 1) * S, max(1.2, S * share(thick, 'thick', 0.02, 0.25))
    leg = H * share(legs, 'legs', 0.12, 1.5) + f * 0.45  # the leg you see, above the shoe
    low = min(bounds(x)[0].z for x in xs)
    stood, before = [f([bounds(x)[k] for x in xs]) for k, f in ((0, corner_low), (1, corner_high))], {o.name for o in bpy.data.objects} - {x.name for x in xs}
    for x in xs:
        place(x, Matrix.Translation((0, 0, leg - low)))
        TREES.clear()
    lo, hi = bounds(main)
    mid = (lo + hi) / 2
    limbs = color if color is not None else 'black'
    out, bones = [], [('hips', None, Vector((mid.x, mid.y, lo.z)), Vector((mid.x, mid.y, lo.z + H * 0.25)), size.x * 0.3), ('chest', 'hips', Vector((mid.x, mid.y, lo.z + H * 0.25)), Vector((mid.x, mid.y, hi.z)), size.x * 0.3)]
    # Legs and shoes: flat under the sole, so it stands.
    sw, sd, sh = f * 0.72, f * 1.25, f * 0.62
    apart = max(size.x * 0.22, sw * 0.56)
    for side, s in (('left', 1), ('right', -1)):
        x = mid.x + s * apart
        top, _ = skin_point(main, Vector((x, mid.y, mid.z)), Vector((0, 0, -1)))
        out.append(limb(f'{side}_leg', [(x, mid.y, top.z + r), (x, mid.y, sh * 0.45)], [r, r], limbs))
        boot = ball(f'{side}_shoe', (x, mid.y - sd * 0.16, sh * 0.42), (sw, sd, sh * 1.16), shoe)
        out.append(cut(boot, box('_floor', (x - sw, x + sw), (mid.y - sd * 2, mid.y + sd * 2), (-sh, 0))))
        knee = Vector((x, mid.y, (top.z + sh) / 2))
        bones += [(f'{side}_leg', 'hips', Vector((x, mid.y, top.z)), knee, r), (f'{side}_shin', f'{side}_leg', knee, Vector((x, mid.y, sh * 0.5)), r), (f'{side}_foot', f'{side}_shin', Vector((x, mid.y, sh * 0.5)), Vector((x, mid.y - sd * 0.5, sh * 0.3)), sw / 2)]
    # Arms with gloves. "wave": its left arm up, the other one down.
    A, g = H * share(arms, 'arms', 0.15, 2), max(3.0, S * share(hands, 'hands', 0.08, 0.6))
    want = str(pose).lower()
    if want not in MASCOT_POSES and want != 'wave':
        say(f'mascot has no pose "{pose}": there is {", ".join(MASCOT_POSES)} and wave; "down" is used')
        want = 'down'
    for side, s in (('left', 1), ('right', -1)):
        elbow, hand = MASCOT_POSES[('up' if s > 0 else 'down') if want == 'wave' else want]
        p, _ = skin_point(main, Vector((mid.x, mid.y, lo.z + H * 0.5)), Vector((s, 0, 0)))
        way = lambda q: p + Vector((s * q[0], q[1], q[2])) * A
        e, h = way(elbow), way(hand)
        h.x = mid.x + s * max(abs(h.x - mid.x), abs(p.x - mid.x) + g * 0.62)
        out.append(limb(f'{side}_arm', [p - Vector((s * r, 0, 0)), e, h], [r, r * 0.95, r * 0.9], limbs))
        d = (h - e).normalized()
        out.append(cylinder(f'{side}_cuff', h - d * g * 0.62, h - d * g * 0.36, max(r * 1.5, g * 0.36), color=glove))
        out.append(ball(f'{side}_glove', h, g, glove))
        flat = d.cross(Vector((0, 1, 0)))
        flat = flat.normalized() if flat.length > 1e-6 else Vector((1, 0, 0))
        inward = flat if flat.x * -s > 0 or (abs(flat.x) < 0.3 and flat.z > 0) else -flat
        for i, (deg, long, wide) in enumerate(((-26, 0.88, 0.17), (0, 0.98, 0.18), (26, 0.88, 0.17), (82, 0.78, 0.17))):
            a = math.radians(deg)
            out.append(limb(f'{side}_{"thumb" if i == 3 else f"finger_{i + 1}"}', [h, h + (d * math.cos(a) + inward * math.sin(a)) * g * long], [g * wide, g * wide], glove))
        bones += [(f'{side}_arm', 'chest', p + (e - p) * 0.08, e, r), (f'{side}_forearm', f'{side}_arm', e, h - d * g * 0.5, r), (f'{side}_hand', f'{side}_forearm', h - d * g * 0.5, h + d * g * 0.9, g * 0.9)]
    # The face: raised, on the front of face_on. White on a dark front, dark on a light one.
    if face:
        OPTS['figure'] = True
        up = Vector((0, 0, leg - low))
        a, b = (screen[2] + up, screen[3] + up) if screen else bounds(front)
        fw, fh, c = b.x - a.x, b.z - a.z, (a + b) / 2
        dark = (screen[4] if screen else lightness(front)) < 0.35
        TREES.clear()
        at = lambda x, z: skin_point(front, Vector((x, c.y, z)), Vector((0, -1, 0)))[0]
        k = share(eyes, 'eyes', 0.03, 0.3) * min(fw, fh)
        for side, s in (('left', 1), ('right', -1)):
            q = at(c.x + s * fw * 0.19, c.z + fh * 0.14)
            out.append(ball(f'{side}_eye', q, (k * 2, k * 0.9, k * 2.6), eye_color or ('white' if dark else 'black')))
            out.append(ball(f'{side}_pupil', q + Vector((0 if dark or eye_color else -k * 0.3, -k * 0.34, 0 if dark or eye_color else k * 0.5)), (k * 1.05, k * 0.5, k * 1.4) if dark or eye_color else (k * 0.7, k * 0.45, k * 0.8), pupil or ('black' if dark or eye_color else 'white')))
        w, up = fw * 0.42, max(-1.0, min(1.5, num(smile, 'smile'))) * fw * 0.42 * 0.32
        pts = [at(c.x + w / 2 * i, c.z - fh * 0.24 + up * i * i) for i in (-1, -0.66, -0.33, 0, 0.33, 0.66, 1)]
        out.append(limb('smile', pts, [max(0.8, k * 0.24)] * 7, line or ('white' if dark else 'black')))
        OPTS['figure'] = False
    JOINTS[str(name)] = bones
    BODIES[str(name)] = []
    STIFF[str(name)] = [tree_of(x) for x in xs]
    whole = join(name, main, *[x for x in xs if x is not main], *out)
    LIFTED[whole.name] = (leg - low, stood[0], stood[1], before)
    say(f'{name}: standing thing with a face, 2 arms with gloves, 2 legs with shoes; the thing itself was lifted {leg - low:.0f} mm onto its legs')
    return whole


# ---- R301: what grows out of a body: one line each, with a length that can be changed ----------------------------------
SPURS = {  # base as a share of the length, tip as a share of the base, degrees it bends, to where, flat, how long it stays thick, its own way
    'horn': (0.30, 0.08, 25, (0, 1, 0), 1.0, 0.9, (0, 0, 1)),
    'claw': (0.38, 0.06, 40, (0, 0, -1), 1.0, 0.7, (0, -1, 0)),
    'spike': (0.36, 0.05, 0, (0, 1, 0), 1.0, 1.0, (0, 0, 1)),
    'ear': (0.55, 0.08, 10, (0, 1, 0), 0.32, None, (0, 0, 1)),
    'tail': (0.24, 0.12, 45, (0, 0, 1), 1.0, 0.85, (0, 1, 0)),
    'tooth': (0.42, 0.08, 12, (0, 1, 0), 1.0, 0.55, (0, 0, -1)),
}


def spur(kind, name, at, length, base, tip, bend, toward, to, on_, color_, both, flat):
    b_, t_, turn_, to_, flat_, keep, way = SPURS[kind]
    n = num(length, 'length')
    if n <= 0:
        raise ModelError(f'{kind}: length must be above 0 (mm from the skin to the tip)')
    base = num(base, 'base') if base is not None else n * b_
    tip = num(tip, 'tip') if tip is not None else base * t_
    if base <= 0 or tip < 0:
        raise ModelError(f'{kind}: base (how thick it starts) must be above 0 and tip 0 or more')
    p, d = Vector(vec(at, 'at')), Vector(way)
    if on_ is not None:
        p, skin_ = put_on(on_, at)
        if kind != 'tooth' and skin_.length > 1e-9:
            d = skin_.normalized()
    if toward is not None:
        d = vec(toward, 'toward')
        if d.length < 1e-9:
            raise ModelError(f'{kind}: toward must not be (0, 0, 0)')
        d.normalize()
    e = vec(to, 'to') if to is not None else Vector(to_)
    e = e - d * e.dot(d)
    if e.length < 0.15:
        e = Vector((0, 0, 1)) - d * d.z if abs(d.z) < 0.9 else Vector((0, 1, 0)) - d * d.y
    e.normalize()
    deg = math.radians(num(bend, 'bend') if bend is not None else turn_)
    if abs(deg) > math.radians(300):
        raise ModelError(f'{kind}: bend is in degrees, at most 300')
    steps = max(24, int(abs(math.degrees(deg)) / 8))
    def thick(s):
        if keep is None:  # a leaf: widest a third of the way
            k = 0.72 + 0.28 * s / 0.35 if s < 0.35 else 1 - ((s - 0.35) / 0.65) ** 1.7
            return max(tip, base * k) / 2
        return (tip + (base - tip) * (1 - s) ** keep) / 2
    run = max(n - tip / 2, n * 0.5)
    pts, rs = [p - d * base * 0.3, p], [thick(0), thick(0)]
    q = p.copy()
    for i in range(steps):
        a = deg * (i + 0.5) / steps
        q = q + (d * math.cos(a) + e * math.sin(a)) * (run / steps)
        pts.append(q.copy())
        rs.append(max(thick((i + 1) / steps), 0.05))
    return limb(name, [tuple(x) for x in pts], rs, color_, flat=flat if flat is not None else flat_, both=both, face=(0, -1, 0) if kind == 'ear' else None, fine=1)


def horn(name, at, length, base=None, tip=None, bend=None, color='white', on=None, toward=None, to=None, both=False, flat=None):
    """A horn that grows out of on= at a place or direction: length = mm from the skin to its tip, base = how thick it starts, bend = degrees it curves (to the back)."""
    return spur('horn', name, at, length, base, tip, bend, toward, to, on, color, both, flat)


def claw(name, at, length, base=None, tip=None, bend=None, color='white', on=None, toward=None, to=None, both=False, flat=None):
    """One curved claw, pointing down at its tip."""
    return spur('claw', name, at, length, base, tip, bend, toward, to, on, color, both, flat)


def spike(name, at, length, base=None, tip=None, bend=None, color='white', on=None, toward=None, to=None, both=False, flat=None):
    """One straight spike standing on the skin."""
    return spur('spike', name, at, length, base, tip, bend, toward, to, on, color, both, flat)


def ear(name, at, length, base=None, tip=None, bend=None, color=None, on=None, toward=None, to=None, both=False, flat=None):
    """A flat ear shaped like a leaf; its flat side looks to the front."""
    return spur('ear', name, at, length, base, tip, bend, toward, to, on, color, both, flat)


def tail(name, at, length, base=None, tip=None, bend=None, color=None, on=None, toward=None, to=None, both=False, flat=None):
    """A tail that gets thinner and bends up."""
    return spur('tail', name, at, length, base, tip, bend, toward, to, on, color, both, flat)


def tooth(name, at, length, base=None, tip=None, bend=None, color='white', on=None, toward=None, to=None, both=False, flat=None):
    """One tooth, pointing down."""
    return spur('tooth', name, at, length, base, tip, bend, toward, to, on, color, both, flat)


def skin(name, lines, radii, color=None, levels=2):
    """One soft body over lines of points that share points (a branch, a hand, antlers), made with Blender's skin modifier. lines = [[(x, y, z), ...], ...], radii = the same lists with a radius per point."""
    if lines and all(isinstance(v, (int, float)) for v in lines[0]):
        lines, radii = [lines], [radii]
    if len(radii) != len(lines):
        raise ModelError(f'skin: {len(lines)} lines need {len(lines)} lists of radii')
    vs, rs, es = [], [], set()
    for line, rr in zip(lines, radii):
        rr = [rr] * len(line) if isinstance(rr, (int, float)) else list(rr)
        if len(line) < 2 or len(rr) != len(line):
            raise ModelError('skin: every line needs at least two points, and a radius for each')
        last = None
        for p, r in zip(line, rr):
            v = vec(p, 'points')
            i = next((k for k, w in enumerate(vs) if (w - v).length < 0.05), None)
            if i is None:
                i = len(vs)
                vs.append(v)
                rs.append(max(0.1, num(r, 'radii')))
            if last is not None and last != i:
                es.add((min(last, i), max(last, i)))
            last = i
    me = bpy.data.meshes.new(str(name))
    me.from_pydata([tuple(v) for v in vs], sorted(es), [])
    o = link(me, name, color)
    m = o.modifiers.new('skin', 'SKIN')
    m.use_smooth_shade = True
    for i, r in enumerate(rs):
        d = me.skin_vertices[0].data[i]
        d.radius = (r, r)
        d.use_root = i == 0
    s = o.modifiers.new('round', 'SUBSURF')
    s.levels = s.render_levels = max(0, min(3, int(num(levels, 'levels'))))
    return bake(o)


def thicken(part, mm=1.0):
    """Every wall and thin part gets this much thicker, for 3D printing; a skin without an inside gets one."""
    o = bake(obj(part))
    mm = num(mm, 'mm')
    if not 0 < mm <= 20:
        raise ModelError('thicken: mm is between 0 and 20')
    lo, hi = bounds(o)
    voxel = max(0.25, max(hi - lo) / 260)
    if open_edges(o.data):
        m = o.modifiers.new('wall', 'SOLIDIFY')
        m.thickness = max(mm, voxel * 2.2)
        m.offset = 0
        m.use_even_offset = True
        o = bake(o)
    else:
        offset(o.data, mm / 2)
    remesh(o, voxel)
    TREES.clear()
    return o


def pose(part, about, turn=(0, 0, 0), x=None, y=None, z=None, soft=5):
    """Bends one piece of a whole body (an arm, a tail, a head of an opened file): what lies in the box x, y, z turns about the point about, softly over soft mm."""
    o = bake(obj(part))
    if x is None and y is None and z is None:
        raise ModelError('pose: say which piece with x, y and/or z as (start, end) in mm')
    c = vec(about, 'about')
    r = [math.radians(num(a, 'turn')) for a in turn]
    box_ = [tuple(sorted(num(v, 'pose') for v in q)) if q is not None else None for q in (x, y, z)]
    s = max(0.01, num(soft, 'soft'))
    hit = 0
    for v in o.data.vertices:
        w = 1.0
        for i, q in enumerate(box_):
            if q is not None:
                w *= max(0.0, min(1.0, min(v.co[i] - q[0], q[1] - v.co[i]) / s + 0.5))
        if w <= 0:
            continue
        hit += 1
        w = w * w * (3 - 2 * w)
        m = Matrix.Rotation(r[2] * w, 4, 'Z') @ Matrix.Rotation(r[1] * w, 4, 'Y') @ Matrix.Rotation(r[0] * w, 4, 'X')
        v.co = c + m @ (v.co - c)
    if not hit:
        lo, hi = bounds(o)
        raise ModelError(f'pose: nothing of {o.name} is in that box; it goes from ({lo.x:.0f}, {lo.y:.0f}, {lo.z:.0f}) to ({hi.x:.0f}, {hi.y:.0f}, {hi.z:.0f})')
    o.data.update()
    TREES.clear()
    return o


def flat_base(part, cut_off=1.0):
    """Cuts the lowest mm off, so it stands flat on the printer, and puts it on z = 0."""
    o = obj(part)
    lo, hi = bounds(o)
    n = num(cut_off, 'cut_off')
    if not 0 < n < (hi.z - lo.z) / 2:
        raise ModelError('flat_base: cut_off is a few mm at most, less than half the height')
    name = o.name
    flat_ = take(o, z=(lo.z + n, hi.z + 1), name=name + '_flat')
    drop(o)
    flat_.name = name
    place(flat_, Matrix.Translation((0, 0, -(lo.z + n))))
    return flat_


# ---- R312: joints that move ------------------------------------------------------------------------------------------

MOVES = []  # every joint(): its place goes along with the holding part
MIN_GAP = 0.2  # closer than this and a printer melts the two together
MIN_HOLD = 0.25  # what has to be in the way when the part is pulled out


def swift(o, others, how):
    """boolean() with Blender's fast solver for closed shapes: a finished figure has a skin of 100,000 faces, and a joint takes ten cuts. Not closed afterwards, or not there in this Blender: the exact one."""
    for x in others:
        kept, m = o.data.copy(), o.modifiers.new('b', 'BOOLEAN')
        m.operation, m.object = how, x
        try:
            m.solver = 'MANIFOLD'
            bake(o)
            good = len(o.data.polygons) and not open_edges(o.data)
            if good:
                # Welding joins corners that only lie close: on a fine skin that opens it again, then it stays as it was cut.
                cut = o.data.copy()
                weld(o)
                if open_edges(o.data):
                    o.data = cut
        except TypeError:
            o.modifiers.clear()
            good = False
        if not good:
            o.data = kept
            boolean(o, [x], how)
    soften(o)
    return o


def solid_ball(at, r):
    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=4, radius=r)
    bmesh.ops.translate(bm, vec=at, verts=bm.verts)
    return from_bm(bm, '_joint')


def material_far(trees, p, way, most):
    """How far the material goes on from p along way (p lies in it)."""
    far, q = 0.0, p.copy()
    for _ in range(12):
        ends = [h for h in (t.ray_cast(q, way) for t in trees) if h[0] is not None]
        if not ends:
            break
        h = min(ends, key=lambda x: x[3])
        far += h[3] + 1e-3
        q = h[0] + way * 1e-3
        if far >= most or not any(in_solid(q, t) for t in trees):
            break
    return min(far, most)


def turning_axes(d, n):
    """n directions all around d."""
    a = d.orthogonal().normalized()
    b = d.cross(a)
    return [a * math.cos(k) + b * math.sin(k) for k in (2 * math.pi * i / n for i in range(n))]


def limb_section(trees, at, d, most):
    """The cut across the limb at this place: (its middle, how far the skin is all around)."""
    ways = turning_axes(d, 24)
    for _ in range(5):
        far = [material_far(trees, at, w, most) for w in ways]
        off = sum((w * f for w, f in zip(ways, far)), Vector()) / 12
        if off.length < 0.05 or max(far) >= most:
            break
        at = at + off * 0.7
    return at, far


def turned_about(at, axis, degrees):
    return Matrix.Translation(at) @ Matrix.Rotation(math.radians(degrees), 4, axis) @ Matrix.Translation(-at)


def twin_of(o, m=None):
    x = o.copy()
    x.data = o.data.copy()
    x.name = '_joint'
    bpy.context.scene.collection.objects.link(x)
    if m is not None:
        x.data.transform(m)
    return x


def loose_shells(o, g, keep):
    """The loose pieces of o with these numbers, as a part of its own."""
    x = twin_of(o)
    bm = bmesh.new()
    bm.from_mesh(x.data)
    bm.verts.ensure_lookup_table()
    bmesh.ops.delete(bm, geom=[v for v in bm.verts if int(g[v.index]) not in keep], context='VERTS')
    bm.to_mesh(x.data)
    bm.free()
    return x


def only_shells(o, g, keep):
    x = loose_shells(o, g, keep)
    o.data = x.data
    drop(x)


def split_off(o, at, d, size):
    """Cuts the solid at a thin round slice; gives what lies on the side of d as a part of its own (None: it stays one piece)."""
    whole = o.data.copy()
    cutter = cylinder('_joint', at - d * 0.03, at + d * 0.03, size)
    swift(o, [cutter], 'DIFFERENCE')
    drop(cutter)
    g, count = loose_groups(o)
    to = np.array([tuple(v.co) for v in o.data.vertices]) - np.array(tuple(at))
    along = to @ np.array(tuple(d))
    beside = np.linalg.norm(to - along[:, None] * np.array(tuple(d)), axis=1) < size
    sides = [set(g[beside & (np.abs(along - s) < 0.004)].tolist()) for s in (0.03, -0.03)]
    if count < 2 or not sides[0] or not sides[1] or sides[0] & sides[1]:
        o.data = whole
        return None
    moving = loose_shells(o, g, sides[0])
    only_shells(o, g, set(range(count)) - sides[0])
    return moving


def main_shell(o, at):
    """Leaves only the skin around this place in o. Eyes, claws and horns that are set on it lie in it as shells of their own: they are kept aside."""
    g, n = loose_groups(o)
    if n < 2:
        return None
    co = np.array([tuple(v.co) for v in o.data.vertices])
    big = np.argsort(-np.bincount(g))
    p = np.array(tuple(at))
    for k in big.tolist():
        c = co[g == k]
        if (c.min(0) <= p).all() and (c.max(0) >= p).all():
            x = loose_shells(o, g, {k})
            if in_solid(at, tree_of(x)):
                rest = loose_shells(o, g, set(range(n)) - {k})
                o.data = x.data
                drop(x)
                return rest
            drop(x)
    return None


def give_back(rest, a, b):
    """The shells that were kept aside go back on the side they sit on."""
    if not rest:
        return
    g, n = loose_groups(rest)
    co = np.array([tuple(v.co) for v in rest.data.vertices])
    ta, tb = tree_of(a), tree_of(b)
    far = lambda t, ps: min(-1.0 if in_solid(Vector(p), t) else t.find_nearest(Vector(p))[3] for p in ps)
    some = lambda k: co[g == k][:: max(1, int((g == k).sum()) // 30)].tolist()
    to_b = {k for k in range(n) if far(tb, some(k)) < far(ta, some(k))}
    for o, ks in ((a, set(range(n)) - to_b), (b, to_b)):
        if ks:
            x = loose_shells(rest, g, ks)
            pour(o, [x])
            drop(x)
    drop(rest)


def joint_at(part, other, at, bone, kind, toward, axis, r, gap, swing, bend, apart, fixed=False):
    if isinstance(part, (list, tuple)):
        part = blend(list(JOINTS)[-1] if JOINTS else 'body', part)
    a = bake(obj(part))
    at = vec(at, 'at')
    kind = str(kind).lower()
    if kind not in ('ball', 'hinge'):
        raise ModelError('joint: kind is "ball" (turns every way) or "hinge" (bends one way, like an elbow or a knee)')
    given = None
    if not isinstance(other, str) or bpy.data.objects.get(other.replace(' ', '_')):
        given = bake(obj(other, 'joint: the second value'))
        if given is a:
            raise ModelError('joint: the second value is another part, or a new name for the limb that code cuts off')
    if toward is not None:
        d = vec(toward, 'toward')
    elif given:
        lo, hi = bounds(given)
        d = (lo + hi) / 2 - at
    else:
        raise ModelError('joint: give toward=(x, y, z), the direction from the joint along the limb that moves: an arm that hangs down (0,0,-1)')
    if d.length < 1e-4:
        raise ModelError('joint: toward must not be (0, 0, 0)')
    d.normalize()
    gap = num(gap, 'gap')
    if not MIN_GAP <= gap <= 1:
        raise ModelError(f'joint: gap is the room between the two parts, {MIN_GAP} to 1 mm (0.35 is right for most printers)')
    label = (given.name if given else str(other).strip().replace(' ', '_')[:50]) or 'limb'
    lo, hi = bounds(a)
    most = (hi - lo).length
    trees = [tree_of(a)] + ([tree_of(given)] if given else [])
    aside = []
    if any(in_solid(at, t) for t in trees):
        aside = [main_shell(o, at) for o in [a] + ([given] if given else [])]
        trees = [tree_of(a)] + ([tree_of(given)] if given else [])
    else:
        p, _, _, far = trees[0].find_nearest(at)
        raise ModelError(f'joint {label}: ({at.x:.0f}, {at.y:.0f}, {at.z:.0f}) is not in {a.name}, but {far:.1f} mm away from it: the nearest place of its skin is ({p.x:.0f}, {p.y:.0f}, {p.z:.0f}). Put at in the middle of the limb')
    asked, melted = at, True
    for k in ([0.12 + 0.08 * i for i in range(10)] if bone else [0]):
        start_ = bone[0] + (bone[1] - bone[0]) * k if bone else asked
        if not any(in_solid(start_, t) for t in trees):
            continue
        at, far = (start_, [r]) if fixed else limb_section(trees, start_, d, most)
        thick, thin = max(far), min(far)
        # In a melted place the middle slides away, into the body or to the other leg.
        melted = thick > thin * (1.35 if bone else 3) or (at - start_).length > thin * (0.25 if bone else 0.8)
        if not melted:
            break
    if bone and melted:
        raise ModelError(f'joint {label}: the limb never stands free of the body: pose="out", or thinner and longer limbs in creature() (proven: arms=0.4, arm_thick=0.09, legs=0.34, leg_thick=0.13)')
    if not given and melted:
        raise ModelError(f'joint {label}: at this place {a.name} is {thick * 2:.0f} mm wide but only {thin * 2:.0f} mm thick: two limbs melted together, or the limb and the body. Keep limbs 6 mm or more apart before blend, or put at further along the limb')
    wall = 1.2
    u, half = None, 0.0
    if kind == 'hinge':
        u = vec({'x': (1, 0, 0), 'y': (0, 1, 0), 'z': (0, 0, 1)}.get(axis, axis) if isinstance(axis, str) else axis, 'axis')
        u = u - d * u.dot(d)
        if u.length < 0.2:
            raise ModelError(f'joint {label}: the axis of a hinge goes across the limb, not along it')
        u.normalize()
        # A positive bend always goes the same way: to the front, or (axis y) away from the middle.
        if u.cross(d).dot(Vector((0, -1, 0)) if abs(u.y) < 0.7 else Vector((1 if at.x >= 0 else -1, 0, 0))) < 0:
            u = -u
        v = u.cross(d)
        real = min(material_far(trees, at, u, most), material_far(trees, at, -u, most))
        half = max(3.2, real)
        deep_ = max(material_far(trees, at, v, most), material_far(trees, at, -v, most))
        if isinstance(bend, (int, float)):
            bend = (0, bend)
        first, last = sorted(num(x, 'bend') for x in bend)
        if first > 0 or last < 0 or last - first < 5 or last - first > 200:
            raise ModelError('joint: bend = (from, to) in degrees around the pose it is in now, for example (0, 90) or (-20, 100)')
        poses = [(u, k) for k in np.linspace(first, last, int(math.ceil((last - first) / 10)) + 1).tolist()]
        ro = max(3.6, num(r, 'r') if r is not None else deep_ * 1.03)  # a limb gets thicker further on
        knob = half > real * 1.02 or ro > deep_ * 1.05
    else:
        swing = num(swing, 'swing')
        rb = num(r, 'r') if r is not None else max(2.5, min(thin - gap - wall, thin * 0.75))
        if rb < 2:
            raise ModelError('joint: a ball smaller than r = 2 breaks')
        # The mouth stays narrower than the ball, and the neck needs its own room in it.
        neck = max(1.2, rb * 0.36)
        inner = rb + gap
        spare = math.asin(min(1, (neck + gap * 0.5) / inner))
        limit = math.degrees(math.asin((rb - max(MIN_HOLD + 0.1, rb * 0.05)) / inner) - spare)
        if swing > limit or swing < 5:
            raise ModelError(f'joint {label}: a ball of r = {rb:.1f} with a gap of {gap:g} swings 5 to {math.floor(limit)} degrees to every side and still stays in; asked {swing:g}. Use swing={math.floor(limit)}, a bigger limb, or kind="hinge" with bend=(from, to)')
        poses = [(k, swing) for k in turning_axes(d, 12)]
        ro = max(thick * 1.03, inner + wall)
        knob = inner + wall > thin
    if knob:
        say(f'joint {label}: the limb is only {thin * 2:.0f} mm thin here, so the joint shows as a knob')
    # 1. Both sides end around the turning point: a round end on the holding part, a hollow in the other.
    before = twin_of(a)
    if given:
        b = given
        swift(before, [b], 'UNION')
    else:
        b = split_off(a, at, d, thick * 1.08 + 0.5)
        if not b:
            drop(before)
            raise ModelError(f'joint {label}: {a.name} stays one piece when it is cut at ({at.x:.0f}, {at.y:.0f}, {at.z:.0f}), {thick * 2:.0f} mm across. Choose a place where the limb stands free of the rest, toward along that limb, and make the limb stand off the body')
        b.name = label
        PARTS.append(b.name)

    def round_end(more, long):
        return solid_ball(at, ro + more) if kind == 'ball' else cylinder('_joint', at - u * long, at + u * long, ro + more)
    end = round_end(0, half * 1.3)
    swift(before, [end], 'INTERSECT')
    drop(end)
    adds = [before]
    if knob:
        adds.append(cylinder('_joint', at - u * half, at + u * half, ro) if kind == 'hinge' else solid_ball(at, inner + wall))
    swift(a, adds, 'UNION')
    for x in adds:
        drop(x)
    # 2. The other side makes room for every pose: what it would hit near the joint goes.
    # Copies of a round end that lie almost on each other keep an exact cut busy for minutes: the round end is cut once, and
    # what is left of the holding side is melted together from all its poses first.
    wide = max(ro * 2.2, ro + 4)
    zone, end = solid_ball(at, wide), round_end(-0.05, wide)
    near = twin_of(a)
    swift(near, [zone], 'INTERSECT')
    drop(zone)
    try:
        swift(near, [end], 'DIFFERENCE')
    except ModelError:
        drop(near)
        near = None  # nothing but the round end is near
    drop(end)
    takes = [round_end(gap, half * 1.4 + gap)]
    if near:
        voxel = max(0.3, wide / 45)
        offset(near.data, gap * 1.25 + voxel * 0.4)
        copies = [twin_of(near, turned_about(at, k, -g)) for k, g in [(d, 0)] + poses]
        swept = pile(copies)
        for x in copies + [near]:
            drop(x)
        remesh(swept, voxel)
        takes.append(swept)
    def pieces():
        g, n = loose_groups(b)
        co = np.array([tuple(p.co) for p in b.data.vertices])
        return g, n, [(co[g == k].min(0), co[g == k].max(0)) for k in range(n)]
    were = pieces()[2]
    for x in takes:
        swift(b, [x], 'DIFFERENCE')
        drop(x)
    g, n, now = pieces()
    if n > 1:
        # Slivers of the cuts go; a piece that was there before (a claw that is set on) or a big one stays.
        whole = lambda k: any(np.allclose(now[k], w, atol=0.05) for w in were)
        keep = {k for k in range(n) if k == np.bincount(g).argmax() or whole(k) or max(now[k][1] - now[k][0]) > ro * 1.5}
        if len(keep) < n:
            only_shells(b, g, keep)
    start = tree_of(b).ray_cast(at, d)
    if start[0] is None:
        raise ModelError(f'joint {label}: nothing of {label} is left in the direction toward=({d.x:.1f}, {d.y:.1f}, {d.z:.1f}): point toward along the limb, or ask less swing or bend')
    # 3. What holds them together.
    pin = None
    mat = next(iter(b.data.materials), None)
    if kind == 'ball':
        spread = math.radians(swing) + spare
        long = max(ro * 1.3, start[3] + 1)
        takes = [solid_ball(at, inner), cylinder('_joint', at, at + d * long, 0.0, long * math.tan(spread))]
        if apart:
            # Slits let the socket spring open when the ball is pushed in.
            for w, low_ in zip(turning_axes(d, 4)[:2], (0.31, 0.43)):
                k = box('_joint', (-0.5, 0.5), (-ro * 1.1, ro * 1.1), (low_, ro * 1.2))
                place(k, Matrix.Translation(at) @ Matrix((w, d.cross(w), d)).transposed().to_4x4())
                takes.append(k)
        for x in takes:
            swift(a, [x], 'DIFFERENCE')
        adds = [solid_ball(at, rb), cylinder('_joint', at, start[0] + d * max(1.5, neck), neck)]
        side, r_hold = 0.0, rb
    else:
        wt = max(1.2, half * 0.36)
        rt = ro - 0.4
        rp = max(1.5, rt * 0.4)
        arm = max(1.4, rt * 0.62)
        deep = start[3] + max(1.5, rt * 0.3)
        side = (wt + gap + half * 0.86) / 2

        def fan(wide, middle, thick_, long, turns):
            """A flat slice across the axis: a disc with an arm, swept over all these turns, as one clean outline."""
            out = []
            for i in range(240):
                t, far_ = 2 * math.pi * i / 240, middle
                for g in turns:
                    x = t - math.radians(g)
                    if math.cos(x) > 1e-3:
                        far_ = max(far_, min(long / math.cos(x), thick_ / max(1e-6, abs(math.sin(x)))))
                out.append((d * math.cos(t) + v * math.sin(t)) * far_)
            return grid_solid([[at - u * wide + p for p in out], [at + u * wide + p for p in out]], '_joint')
        # The slot takes the whole round end away: no film is left around the tongue.
        takes = [fan(wt + gap, ro + 0.1, arm + gap, deep + ro, np.arange(first, last + 0.1, 1).tolist())]
        swift(a, takes, 'DIFFERENCE')
        eye_ = fan(wt, rt, arm, deep, [0])
        bore = cylinder('_joint', at - u * (wt + 1), at + u * (wt + 1), rp + gap)
        swift(eye_, [bore], 'DIFFERENCE')
        drop(bore)
        adds = [eye_]
        if apart:
            bore = cylinder('_joint', at - u * (half + 2), at + u * (half + 2), rp + 0.05)
            swift(a, [bore], 'DIFFERENCE')
            drop(bore)
            pin = cylinder(label + '_pin', at - u * half, at + u * half, rp, color='silver')
            say(f'joint {label}: {pin.name} is printed loose and pressed in from the side')
        else:
            rod = cylinder('_joint', at - u * half * 0.86, at + u * half * 0.86, rp)
            swift(a, [rod], 'UNION')
            drop(rod)
        r_hold = rt
    for x in takes:
        drop(x)
    for x in adds:
        x.data.materials.clear()
        x.data.materials.append(mat or material(None))
    swift(b, adds, 'UNION')
    for x in adds:
        drop(x)
    # The cuts can leave crumbs of a few triangles: one of 0.2 mm in the slot counted as a wall and cost a whole knee.
    for o in (a, b):
        g, n = loose_groups(o)
        co = np.array([tuple(p.co) for p in o.data.vertices])
        keep = {k for k in range(n) if (co[g == k].max(0) - co[g == k].min(0)).max() > 0.6}
        if keep and len(keep) < n:
            only_shells(o, g, keep)
    for x in aside:
        give_back(x, a, b)
    MOVES.append({'name': label, 'kind': kind, 'a': a.name, 'b': b.name, 'at': at.copy(), 'd': d.copy(), 'u': (u or d.orthogonal().normalized()).copy(), 'side': side, 'r': r_hold, 'ro': ro, 'gap': gap, 'asked': [first, last] if kind == 'hinge' else [swing], 'pin': pin.name if pin else None})
    return (a, b, pin) if pin else (a, b)


def bone_near(at):
    """The bone of the newest creature() this place lies closest to: (its name, the place on it, how far off, how long it is)."""
    best = None
    for n, _, p, q, _ in (list(JOINTS.values())[-1] if JOINTS else []):
        if n.split('_')[-1] in ('arm', 'forearm', 'leg', 'shin', 'neck', 'mid', 'tail', 'end', 'tip'):
            w = q - p
            on_ = p + w * max(0.0, min(1.0, (at - p).dot(w) / max(1e-6, w.dot(w))))
            if best is None or (at - on_).length < best[2]:
                best = (n, on_, (at - on_).length, w.length)
    return best


def bone_named(word):
    """"left elbow", "arm_l", "knee_right" -> the bone, and the ones that come after it along the same limb."""
    bones = {b[0]: b for b in (list(JOINTS.values())[-1] if JOINTS else [])}
    k = [w for w in re.split(r'[^a-z0-9]+', str(word).lower()) if w]
    side = next((x for w in k for x, ws in (('left', ('left', 'l')), ('right', ('right', 'r'))) if w in ws), None)
    core = '_'.join(w for w in k if w not in ('left', 'right', 'l', 'r', 'joint', 'bone'))
    core = {'hand': 'forearm', 'wrist': 'forearm', 'foot': 'shin', 'ankle': 'shin', 'fore': 'forearm', 'head': 'neck'}.get(core, BEND_WORDS.get(core, core))
    name = f'{side}_{core}' if side and f'{side}_{core}' in bones else core
    if name not in bones:
        return []
    chain = [name]
    for _ in range(2):
        after = [b for b in bones if bones[b][1] == chain[-1] and b.split('_')[-1] not in ('hand', 'foot', 'head')]
        if name in ('neck', 'chest', 'hips') or len(after) != 1:
            break
        chain.append(after[0])
    return [bones[b] for b in chain]


def jaw_joint(a, label, bend, gap):
    """R328: the lower jaw of a creature() is cut loose under the mouth line and hangs on a hinge between the cheeks."""
    hc, hw, hd, _ = list(SKULLS.values())[-1]
    # At the back corner of the mouth, in front of the throat: further back the neck would be cut off with it.
    at = Vector((hc.x, hc.y - hd * 0.46, hc.z - hd * 0.32))
    front = at.y - 0.5  # the hinge itself lies in the skin of the head
    loose = [bpy.data.objects.get(n) for n in dict.fromkeys(j[k] for j in MOVES for k in ('b', 'a'))]
    host = next((o for o in [a, *loose] if o and in_solid(at, tree_of(o))), None)
    if not host:
        raise ModelError(f'joint {label}: the head of this figure is not where creature() made it: make this joint before the head is moved, and give the neck room: neck=0.12, snout=0.20 in creature()')
    lo, _ = bounds(host)
    tip = tree_of(host).ray_cast(Vector((hc.x, lo.y - 10, at.z)), Vector((0, 1, 0)))[0]
    if not tip or at.y - tip.y < 7:
        raise ModelError(f'joint {label}: the face is too flat for a jaw that opens: snout=0.14 or more in creature()')
    def below(top):
        return box('_joint', (hc.x - hw * 1.2, hc.x + hw * 1.2), (lo.y - 5, front), (hc.z - hd * 0.56, top))
    mouth_at = hc.z - hd * 0.245
    jaw = twin_of(host)
    low = below(mouth_at - gap)
    swift(jaw, [low], 'INTERSECT')
    drop(low)
    low = below(mouth_at)
    swift(host, [low], 'DIFFERENCE')
    drop(low)
    jaw.name = label
    PARTS.append(jaw.name)
    return joint_at(host, jaw, at, None, 'hinge', (0, -1, 0), 'x', max(3.6, hd * 0.15), gap, 25, bend, False, fixed=True)


def joint(part, other, at=None, kind='ball', toward=None, axis='x', r=None, gap=0.35, swing=25, bend=None, apart=False):
    """A joint that really moves after printing. part keeps the socket (or the fork), other gets the ball (or the tongue). other = a part, or a new name: then code cuts that limb off part at this place. A joint that cannot be made is left out and told: the figure is never lost for it."""
    if isinstance(part, (list, tuple)):
        part = blend(list(JOINTS)[-1] if JOINTS else 'body', part)
    a = bake(obj(part))
    label = other if isinstance(other, str) else obj(other, 'joint: the second value').name
    if isinstance(other, str):
        # "arm" for the left one and "arm" again for the right one: two limbs, not the same one twice.
        other = other.replace(' ', '_')
        n, base = 2, other
        while any(other == j['b'] for j in MOVES):
            other = f'{base}_{n}'
            n += 1
        label = other
    known = not isinstance(other, str) or bpy.data.objects.get(other.replace(' ', '_'))
    kind = str(kind).lower()
    if not known and SKULLS and re.search(r'(^|_)jaw(_|$)', f'{label} {at if isinstance(at, str) else ""}'.lower().replace(' ', '_')):
        was = [(o, o.data.copy()) for o in [bpy.data.objects.get(n) for n in dict.fromkeys([a.name, *(j[k] for j in MOVES for k in ('a', 'b'))])] if o]
        parts, there, before = list(PARTS), set(bpy.data.objects), list(MOVES)
        try:
            out = jaw_joint(a, label, (0, 25) if bend is None else bend if not isinstance(bend, (int, float)) else (0, abs(bend)), gap)
            bad = next((j['fault'] for j in check_joints(list(dict.fromkeys(bpy.data.objects[j[k]] for j in MOVES for k in ('a', 'b', 'pin') if j[k]))) if not j['ok']), None)
            if bad:
                raise ModelError(bad)
            return (a, out[1])
        except ModelError as e:
            for o, m in was:
                o.data = m
            for o in [o for o in bpy.data.objects if o not in there]:
                bpy.data.objects.remove(o)
            PARTS[:] = parts
            MOVES[:] = before
            LEFT_OUT.append({'name': str(label), 'kind': 'hinge', 'asked': [], 'ok': False, 'fault': f'joint {label}: left out, the jaw is still solid: {e}. Proven for a jaw and a head that both move: neck=0.12, snout=0.20, head=0.27 in creature()'})
            return (a, a)
    places = []  # (at, bone, toward)
    named = bone_named(at if isinstance(at, str) else label if at is None else '')
    if isinstance(at, str) or at is None:
        places = [(None, b, None) for b in named]
        if not places:
            bones = ', '.join(b[0] for b in (list(JOINTS.values())[-1] if JOINTS else []))
            raise ModelError(f'joint {label}: ' + (f'no bone "{at or label}"; at = one of: {bones}' if bones else 'give at=(x, y, z), the middle of the limb, and toward=(x, y, z); only a creature() or mascot() has bones to name'))
    else:
        at = vec(at, 'at')
        near = bone_near(at)
        way = toward
        if way is None and near and near[2] < near[3]:
            b = next(b for b in list(JOINTS.values())[-1] if b[0] == near[0])
            way = tuple(b[3] - b[2])
        places = [(at, None, way)]
        if near and near[2] < near[3] and not known:
            places += [(None, b, None) for b in bone_named(near[0])]
    was = [(o, o.data.copy()) for o in ([a] if not known else [a, bake(obj(other, 'joint: the second value'))])]
    parts, there, why, before = list(PARTS), set(bpy.data.objects), [], list(MOVES)
    for spot, bone, way in places:
        turns = axis
        if bone:
            d = (bone[3] - bone[2]).normalized()
            way, spot = tuple(d), tuple(bone[2] + (bone[3] - bone[2]) * 0.12)
            turns = 'y' if axis == 'x' and abs(d.x) > 0.9 else axis
        span = bend
        knee = bone and bone[0].endswith('shin')
        if span is None:
            span = (-40, 0) if knee else (0, 60 if bone else 90)
        elif isinstance(span, (int, float)):
            span = (0, span)
        if knee and min(span) >= 0:
            span = (-max(span), 0)  # a knee bends backwards
        # A second joint in a limb that was cut off already (tail, then the middle of the tail), or the arm given where the
        # body was meant (body, fore = joint(arm, …) makes "body" the arm): the piece that has this place.
        host = a
        if not known and not in_solid(Vector(spot), tree_of(a)):
            loose = [bpy.data.objects.get(n) for n in dict.fromkeys(j[k] for j in MOVES for k in ('b', 'a'))]
            host = next((o for o in loose if o and in_solid(Vector(spot), tree_of(o))), a)
            if host not in [o for o, _ in was]:
                was.append((host, host.data.copy()))
        # No room at the top of the bone (a foot with claws under a short shin): a little further along it there may be.
        for f, along in ((1, 0), (0.6, 0), (0.4, 0), *(((1, 0.16), (0.6, 0.16), (0.6, 0.3)) if bone else ())):
            try:
                if along:
                    spot = tuple(bone[2] + (bone[3] - bone[2]) * (0.12 + along))
                out = joint_at(host, other, spot, bone and (bone[2], bone[3]), kind, way, turns, r, gap, num(swing, 'swing') * f, tuple(num(x, 'bend') * f for x in span), apart)
                # An elbow close to the shoulder can close or block it: a joint that spoils one made before is not made.
                bad = next((j['fault'] for j in check_joints(list(dict.fromkeys(bpy.data.objects[j[k]] for j in MOVES for k in ('a', 'b', 'pin') if j[k]))) if not j['ok']), None)
                if bad:
                    raise ModelError(f'joint {label}: no room there, it swings into the rest: {bad}')
                if f < 1:
                    say(f'joint {label}: it moves less than asked, there was no room for more')
                if bone and len(places) > 1 and bone is not places[0][1]:
                    say(f'joint {label}: placed on the bone {bone[0]}')
                return (a, *out[1:])
            except ModelError as e:
                why.append(str(e))
                for o, m in was:
                    o.data = m.copy()
                for o in [o for o in bpy.data.objects if o not in there]:
                    bpy.data.objects.remove(o)
                PARTS[:] = parts
                MOVES[:] = before
                if not re.search(r'is left|swings|bigger than the part', str(e)):
                    break
    text = re.sub(r'^joint [^:]*: ', '', why[0])
    if 'jaw' in text and 'neck' not in text:
        text += '. Proven for a jaw and a head that both move: neck=0.12, snout=0.20, head=0.27 in creature()'
    LEFT_OUT.append({'name': str(label), 'kind': 'hinge' if kind == 'hinge' else 'ball', 'asked': [], 'ok': False, 'fault': f'joint {label}: left out, that limb is still solid: {text}'})
    return (a, was[1][0] if known else a) + ((a,) if apart and kind == 'hinge' else ())


LEFT_OUT = []  # joints that could not be made


def move_joints(o, m):
    """The place of a joint goes along when the holding part is moved, turned or scaled as a whole."""
    k = abs(m.determinant()) ** (1 / 3)
    for j in MOVES:
        if j['a'] == o.name:
            j['at'] = m @ j['at']
            for w in ('d', 'u'):
                j[w] = (m.to_3x3() @ j[w]).normalized()
            for w in ('side', 'r', 'ro', 'gap'):
                j[w] *= k


def near_points(co, ix, at, far, n):
    """Points spread over the skin within far of at."""
    t = co[ix]
    mid = t.mean(1)
    t = t[np.linalg.norm(mid - at, axis=1) < far + np.linalg.norm(t - mid[:, None], axis=2).max(1)]
    if not len(t):
        return np.zeros((0, 3))
    size = np.linalg.norm(np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0]), axis=1)
    k = np.arange(n * 3)
    i = np.searchsorted(np.cumsum(size), (k + 0.5) / len(k) * size.sum()).clip(max=len(t) - 1)
    a, b = (k * 0.7548776662) % 1, (k * 0.5698402910) % 1
    over = a + b > 1
    a, b = np.where(over, 1 - a, a), np.where(over, 1 - b, b)
    p = t[i, 0] + a[:, None] * (t[i, 1] - t[i, 0]) + b[:, None] * (t[i, 2] - t[i, 0])
    p = p[np.linalg.norm(p - at, axis=1) < far]
    return p[::max(1, len(p) // n)]


def check_joints(objs):
    """Every joint on the finished model as it is printed: are both sides loose from each other, with room between them, does it hold when it is pulled, and does it turn as far as asked without hitting anything."""
    if not MOVES:
        return []
    grow = lambda co, ix: BVHTree.FromPolygons(co.tolist(), ix.tolist())
    shells = []
    for o in objs:
        g, n = loose_groups(o)
        co, ix = triangles(o.data)
        co = co.astype('d')
        of = g[ix[:, 0]] if len(ix) else np.zeros(0, 'i')
        for k in range(n):
            t = ix[of == k]
            if len(t):
                used, back = np.unique(t, return_inverse=True)
                c, back = co[used], back.reshape(-1, 3)
                shells.append({'name': o.name, 'co': c, 'ix': back, 'tree': grow(c, back), 'lo': c.min(0), 'hi': c.max(0)})
    up, bridges = list(range(len(shells))), []

    def root(i):
        while up[i] != i:
            i = up[i]
        return i
    for i, s in enumerate(shells):
        for k in range(i):
            t = shells[k]
            if root(i) == root(k) or (s['lo'] > t['hi']).any() or (t['lo'] > s['hi']).any():
                continue
            pairs = s['tree'].overlap(t['tree'])
            if pairs or in_solid(Vector(s['co'][0]), t['tree']) or in_solid(Vector(t['co'][0]), s['tree']):
                up[root(i)] = root(k)
                bridges.append((s['name'], t['name'], s['co'][s['ix'][pairs[0][0]]].mean(0) if pairs else s['co'][0]))
    owner = lambda p: next((root(i) for i, s in enumerate(shells) if in_solid(p, s['tree'])), None)
    ends = []
    for j in MOVES:
        back = j['at'] - j['d'] * j['ro'] * 0.7 + j['u'] * j['side'] if j['kind'] == 'hinge' else j['at'] - j['d'] * (j['r'] + j['gap'] + 0.5)
        ends.append([owner(back), owner(j['at'] + (j['d'] * j['r'] * 0.8 if j['kind'] == 'hinge' else j['d'] * 0))])
    for j, e in zip(MOVES, ends):
        # A pin that is pressed in goes with the fork.
        for i, s in enumerate(shells):
            if j['pin'] and s['name'] == j['pin'] and e[0] is not None and root(i) not in e:
                up[root(i)] = root(e[0])
    ends = [[None if x is None else root(x) for x in e] for e in ends]
    out = []
    for n, (j, (a, b)) in enumerate(zip(MOVES, ends)):
        r = {'name': j['name'], 'kind': j['kind'], 'asked': [round(x) for x in j['asked']], 'ok': False}
        out.append(r)
        if a is None or b is None:
            r['fault'] = f'joint {j["name"]}: a part of it is gone, cut away or covered by something made after it: make the joints last, after every blend, join and cut'
            continue
        if a == b:
            near = min(bridges, key=lambda x: np.linalg.norm(x[2] - np.array(tuple(j['at']))), default=None)
            r['fault'] = f'joint {j["name"]}: both sides are one solid, so it cannot move' + (f': {near[0]} and {near[1]} are in each other at ({near[2][0]:.0f}, {near[2][1]:.0f}, {near[2][2]:.0f})' if near else '') + '. Make the joints last, after every other part, and keep parts that do not move along away from it'
            continue
        # What moves along: everything that hangs on the other side by other joints.
        moving, more = {b}, True
        while more:
            more = False
            for m, (x, y) in enumerate(ends):
                if m != n and None not in (x, y) and (x in moving) != (y in moving) and a not in (x, y):
                    moving |= {x, y}
                    more = True
        still = [s for i, s in enumerate(shells) if root(i) not in moving]
        goes = [s for i, s in enumerate(shells) if root(i) in moving]
        hold = [s for i, s in enumerate(shells) if root(i) == a]
        own = [s for i, s in enumerate(shells) if root(i) == b]
        at = np.array(tuple(j['at']))
        zone = j['ro'] + j['gap'] + 1
        pa = np.concatenate([near_points(s['co'], s['ix'], at, zone, 1500) for s in hold]).tolist()
        pb = np.concatenate([near_points(s['co'], s['ix'], at, zone, 1500) for s in own]).tolist()
        room = min((min(t['tree'].find_nearest(Vector(p))[3] for t in ts) for ps, ts in ((pb, hold), (pa, own)) for p in ps), default=0.0)
        r['gap'] = round(room, 2)

        def in_the_way(w):
            """How deep the two sides are in each other when the moving one is shifted by w."""
            deep = 0.0
            for ps, ts, by in ((pb[::5], hold, w), (pa[::5], own, -w)):
                for p in ps:
                    q = Vector(p) + by
                    for t in ts:
                        s = t['tree'].find_nearest(q)[3]
                        if s > deep and in_solid(q, t['tree']):
                            deep = s
            return deep
        d, u = j['d'], j['u']
        v = u.cross(d)
        weak, way = 1e9, d
        for w in (d, u, -u, v, -v, d + u, d - u, d + v, d - v, -d):
            w = w.normalized()
            deep = 0.0
            for k in range(1, 9):
                deep = max(deep, in_the_way(w * (j['r'] * 0.25 * k)))
                if deep > 1:
                    break
            if deep < weak:
                weak, way = deep, w
        r['holds'] = round(weak, 2)
        # Turned to every asked pose.
        if j['kind'] == 'hinge':
            lo, hi = j['asked']
            plan = [[(u, k) for k in np.arange(0, hi, 10).tolist() + [hi]], [(u, -k) for k in np.arange(10, -lo, 10).tolist() + ([-lo] if lo else [])]]
        else:
            s = j['asked'][0]
            plan = [[(k, g) for g in ([0] if i == 0 else []) + [s / 2, s]] for i, k in enumerate(turning_axes(d, 8))]
        hits, reached = None, []
        for line in plan:
            good = 0.0
            for k, g in line:
                m = np.array(turned_about(j['at'], k, g))
                hit = None
                for s in goes:
                    co = s['co'] @ m[:3, :3].T + m[:3, 3]
                    lo_, hi_, t = co.min(0), co.max(0), None
                    for o in still:
                        if hit or (lo_ > o['hi']).any() or (o['lo'] > hi_).any():
                            continue
                        t = t or grow(co, s['ix'])
                        pairs = t.overlap(o['tree'])
                        if pairs:
                            hit = (s['name'], o['name'], co[s['ix'][pairs[0][0]]].mean(0), g)
                if hit:
                    hits = hits or hit
                    break
                good = g
            reached.append(good)
        r['turns'] = [round(reached[1]), round(reached[0])] if j['kind'] == 'hinge' else [round(min(reached))]
        faults = []
        if room < MIN_GAP:
            faults.append(f'only {room:.2f} mm is between the two sides, a printer melts them together: keep {MIN_GAP} or more' + (' (code scaled the whole model after the joint was made: build it at the asked size)' if OPTS.get('scaled', 1) < 0.99 else ''))
        if weak < MIN_HOLD:
            faults.append(f'it falls out when it is pulled {way_word(way)}: only {weak:.2f} mm is in the way, {MIN_HOLD} is needed')
        full = j['asked'] if j['kind'] == 'hinge' else [0, j['asked'][0]]
        if hits and sum(abs(x) for x in r['turns']) < max(5, 0.5 * sum(abs(x) for x in full)):
            x = hits[2]
            faults.append((f'{hits[0]} is in {hits[1]} at ({x[0]:.0f}, {x[1]:.0f}, {x[2]:.0f}) in the pose it is made in' if not hits[3] else f'turned {abs(hits[3]):.0f} degrees {hits[0]} hits {hits[1]} at ({x[0]:.0f}, {x[1]:.0f}, {x[2]:.0f}): ask less, or give the limb more room there'))
        r['ok'] = not faults
        if faults:
            r['fault'] = f'joint {j["name"]}: ' + '; '.join(faults)
    return out


HELPERS = {f.__name__: f for f in (thicken, pose, flat_base, horn, claw, spike, ear, tail, tooth, skin, box, ball, limb, cylinder, disc, cone, tube, ring, lathe, plate, text3d, mesh, gear, thread, move, turn, lean_back, scale, fit, copy, mirror, cut, hole, join, blend, color, paint, hollow, keep_solid, round_edges, ring_of, row_of, earlier, loft, profile, on, creature, mascot, plates, spikes, claws, eye, mouth, cloth, hair, smooth, open_file, pieces, take, bend, hold, wear, hat, cape, staff, star, joint)}


# ---- After the script ----------------------------------------------------------------------------------------------

def finish(fit_to=None):
    """Everything visible becomes clean meshes; names with _ are helpers and go."""
    out = []
    bpy.context.view_layer.update()
    for o in list(bpy.context.scene.objects):
        if o.type in ('CAMERA', 'LIGHT', 'EMPTY', 'ARMATURE', 'LATTICE') or o.name.startswith('_') or o.hide_render or o.hide_get():
            continue
        if o.type not in ('MESH', 'CURVE', 'FONT', 'META', 'SURFACE'):
            continue
        if o.type == 'META' and '.' in o.name:
            continue  # one ball of a family: the first one carries the shape
        out.append(o)
    out = [bake(o) for o in out]
    keep = set(out)
    for o in list(bpy.data.objects):
        if o not in keep:
            bpy.data.objects.remove(o)
    out = [o for o in out if len(o.data.polygons)]
    if not out:
        raise ModelError('Empty scene: the script made no part (names that start with _ are helpers and are left out)')
    for o in out:
        tidy(o)
        if open_edges(o.data):
            bm = bmesh.new()
            bm.from_mesh(o.data)
            bmesh.ops.holes_fill(bm, edges=[e for e in bm.edges if e.is_boundary], sides=0)
            bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
            bm.to_mesh(o.data)
            bm.free()
        if not o.data.materials:
            o.data.materials.append(material(None))
    # The one size the user asked for (say 120 mm high) is made exact: the whole model scales along.
    for side, mm in (fit_to or {}).items():
        i = {'width': 0, 'depth': 1, 'height': 2}.get(side)
        lo = min(bounds(o)[0][i] for o in out)
        hi = max(bounds(o)[1][i] for o in out)
        k = mm / max(1e-6, hi - lo)
        if abs(k - 1) > 0.002:
            for o in out:
                place(o, Matrix.Scale(k, 4))
            OPTS['scaled'] = k
            if abs(k - 1) > 0.01:
                say(f'the script made it {hi - lo:.0f} mm in {side}; code scaled the whole model to the asked {mm:g} mm')
        break
    lo, hi = all_bounds(out)
    for o in [] if OPTS.get('asIs') else out:
        heal(o, max(1, hi.z - lo.z))
    return out


def triangles(me):
    me.calc_loop_triangles()
    co = np.empty(len(me.vertices) * 3, 'f')
    me.vertices.foreach_get('co', co)
    ix = np.empty(len(me.loop_triangles) * 3, 'i')
    me.loop_triangles.foreach_get('vertices', ix)
    return co.reshape(-1, 3), ix.reshape(-1, 3)


def facts(o):
    co, ix = triangles(o.data)
    t = co[ix].astype('d')
    volume = float(abs(np.einsum('ij,ij->i', t[:, 0], np.cross(t[:, 1], t[:, 2])).sum() / 6))
    lo, hi = co.min(0), co.max(0)
    return {'name': o.name, 'watertight': open_edges(o.data) == 0, 'verts': len(co), 'faces': len(ix), 'volume': volume, 'bbox_min': [float(x) for x in lo], 'bbox_max': [float(x) for x in hi], 'size': [float(x) for x in hi - lo]}


def write_stl(path, objs):
    ts = []
    for o in objs:
        co, ix = triangles(o.data)
        ts.append(co[ix])
    t = np.concatenate(ts).astype('<f4')
    n = np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0])
    n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-20)
    rec = np.zeros(len(t), dtype=[('n', '<f4', 3), ('v', '<f4', (3, 3)), ('a', '<u2')])
    rec['n'], rec['v'] = n, t
    with open(path, 'wb') as f:
        f.write(b'HiveMind (Blender), mm'.ljust(80, b' '))
        f.write(np.uint32(len(t)).tobytes())
        f.write(rec.tobytes())


def write_3mf(path, objs):
    parts, items = [], []
    for k, o in enumerate(objs, 1):
        co, ix = triangles(o.data)
        v = ''.join('<vertex x="%.4f" y="%.4f" z="%.4f"/>' % tuple(p) for p in co.tolist())
        t = ''.join('<triangle v1="%d" v2="%d" v3="%d"/>' % tuple(p) for p in ix.tolist())
        name = ''.join(c for c in o.name if c.isalnum() or c in '_-')
        parts.append(f'<object id="{k}" type="model" name="{name}"><mesh><vertices>{v}</vertices><triangles>{t}</triangles></mesh></object>')
        items.append(f'<item objectid="{k}"/>')
    model = f'<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>{"".join(parts)}</resources><build>{"".join(items)}</build></model>'
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>')
        z.writestr('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="r0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>')
        z.writestr('3D/3dmodel.model', model)


def render(path, objs, size=512):
    """Front, side, top and a three-quarter view in one picture (Cycles on the processor: no graphics card needed)."""
    sc = bpy.context.scene
    sc.render.engine = 'CYCLES'
    sc.cycles.device = 'CPU'
    sc.cycles.samples = 24
    sc.cycles.use_denoising = True
    sc.cycles.max_bounces = 4
    sc.render.resolution_x = sc.render.resolution_y = size
    sc.render.resolution_percentage = 100
    sc.render.image_settings.file_format = 'PNG'
    sc.render.film_transparent = True  # the backdrop is put behind it below
    sc.render.image_settings.color_mode = 'RGBA'
    sc.render.use_persistent_data = True
    sc.view_settings.view_transform = 'Standard'
    w = sc.world or bpy.data.worlds.new('w')
    sc.world = w
    w.use_nodes = True
    bg = w.node_tree.nodes['Background']
    bg.inputs[0].default_value = (0.8, 0.84, 0.9, 1)
    bg.inputs[1].default_value = 0.55
    lo = Vector([min(bounds(o)[0][i] for o in objs) for i in range(3)])
    hi = Vector([max(bounds(o)[1][i] for o in objs) for i in range(3)])
    c = (lo + hi) / 2
    r = max((hi - lo).length / 2, 0.01)
    cam = bpy.data.objects.new('hm_cam', bpy.data.cameras.new('hm_cam'))
    sc.collection.objects.link(cam)
    sc.camera = cam
    lamp = bpy.data.objects.new('hm_sun', bpy.data.lights.new('hm_sun', 'SUN'))
    lamp.data.energy = 2.6
    lamp.data.angle = 0.25
    sc.collection.objects.link(lamp)
    sheet = np.zeros((size * 2, size * 2, 4), 'f')
    views = [((0, -1, 0), 0, 1), ((1, 0, 0), 1, 1), ((0, 0, 1), 0, 0), ((0.62, -0.95, 0.5), 1, 0)]
    for k, (d, col, row) in enumerate(views):
        d = Vector(d).normalized()
        cam.location = c + d * r * 6
        q = (-d).to_track_quat('-Z', 'Y')
        cam.rotation_euler = q.to_euler() if k != 2 else (0, 0, 0)
        cam.data.clip_start = r * 0.01
        cam.data.clip_end = r * 20
        if k < 3:
            cam.data.type = 'ORTHO'
            s = hi - lo
            cam.data.ortho_scale = 1.12 * max(s.x if k != 1 else s.y, s.z if k != 2 else s.y, 1e-3)
        else:
            cam.data.type = 'PERSP'
            cam.data.angle = 2 * math.asin(min(0.9, 1.02 / 6))
        side = d.cross(Vector((0, 0, 1)))
        side = side.normalized() if side.length > 0.01 else Vector((1, 0, 0))
        light = (d + side * -0.55 + Vector((0, 0, 0.75))).normalized()
        lamp.rotation_euler = (-light).to_track_quat('-Z', 'Y').to_euler()
        one = f'{path}.{k}.png'
        sc.render.filepath = one
        bpy.ops.render.render(write_still=True)
        im = bpy.data.images.load(one)
        px = np.empty(size * size * 4, 'f')
        im.pixels.foreach_get(px)
        px = px.reshape(size, size, 4)
        # A blue backdrop: grey, white and black parts all stand out against it.
        px[..., :3] = px[..., :3] * px[..., 3:] + np.array((0.42, 0.52, 0.66), 'f') * (1 - px[..., 3:])
        px[..., 3] = 1
        sheet[row * size:(row + 1) * size, col * size:(col + 1) * size] = px
        bpy.data.images.remove(im)
        os.remove(one)
    sheet[size - 1:size + 1, :] = sheet[:, size - 1:size + 1] = (0.35, 0.37, 0.4, 1)
    im = bpy.data.images.new('hm_sheet', size * 2, size * 2)
    im.pixels.foreach_set(sheet.ravel())
    im.filepath_raw = path
    im.file_format = 'PNG'
    im.save()
    bpy.data.images.remove(im)
    bpy.data.objects.remove(cam)
    bpy.data.objects.remove(lamp)


# R196: one larger picture per side (next to the user's picture of that side), and the outline seen from there in mm.
# The camera is on that side of the model: front = at -y, back = at +y, left = at -x, right = at +x; angle = three-quarter.
SIDES = {'front': (0, -1, 0), 'back': (0, 1, 0), 'left': (-1, 0, 0), 'right': (1, 0, 0), 'angle': (0.62, -0.95, 0.5)}
MASK_ROWS = 160


def render_sides(here, objs, sides, size=512, zoom=None):
    """zoom=(from, to): only that part of the height, as shares of it."""
    views = {**SIDES, 'top': (0, -0.02, 1), 'below': (0.35, -0.6, -0.75), 'angle_back': (-0.62, 0.95, 0.5)}
    sc = bpy.context.scene
    sc.render.engine = 'CYCLES'
    sc.cycles.device = 'CPU'
    sc.cycles.samples = 16
    sc.cycles.use_denoising = True
    sc.cycles.max_bounces = 4
    sc.render.resolution_x = sc.render.resolution_y = size
    sc.render.resolution_percentage = 100
    sc.render.image_settings.file_format = 'PNG'
    sc.render.image_settings.color_mode = 'RGBA'
    sc.render.film_transparent = True
    sc.view_settings.view_transform = 'Standard'
    w = sc.world or bpy.data.worlds.new('w')
    sc.world = w
    w.use_nodes = True
    w.node_tree.nodes['Background'].inputs[0].default_value = (0.8, 0.84, 0.9, 1)
    w.node_tree.nodes['Background'].inputs[1].default_value = 0.55
    lo = Vector([min(bounds(o)[0][i] for o in objs) for i in range(3)])
    hi = Vector([max(bounds(o)[1][i] for o in objs) for i in range(3)])
    c = (lo + hi) / 2
    r = max((hi - lo).length / 2, 0.01)
    cam = bpy.data.objects.new('hm_cam2', bpy.data.cameras.new('hm_cam2'))
    sc.collection.objects.link(cam)
    sc.camera = cam
    lamp = bpy.data.objects.new('hm_sun2', bpy.data.lights.new('hm_sun2', 'SUN'))
    lamp.data.energy = 2.6
    lamp.data.angle = 0.25
    sc.collection.objects.link(lamp)
    out = []
    s = hi - lo
    if zoom:
        c = Vector((c.x, c.y, lo.z + s.z * (zoom[0] + zoom[1]) / 2))
    for name in sides:
        if name not in views:
            continue
        d = Vector(views[name]).normalized()
        cam.location = c + d * r * 6
        cam.rotation_euler = (-d).to_track_quat('-Z', 'Y').to_euler()
        cam.data.clip_start = r * 0.01
        cam.data.clip_end = r * 20
        if zoom:
            cam.data.type = 'ORTHO'
            cam.data.ortho_scale = max(1.25 * s.z * (zoom[1] - zoom[0]), 1e-3)
        elif name in ('front', 'back', 'left', 'right'):
            cam.data.type = 'ORTHO'
            cam.data.ortho_scale = 1.1 * max(s.x if name in ('front', 'back') else s.y, s.z, 1e-3)
        else:
            cam.data.type = 'PERSP'
            cam.data.angle = 2 * math.asin(min(0.9, 1.02 / 6))
        side = d.cross(Vector((0, 0, 1)))
        side = side.normalized() if side.length > 0.01 else Vector((1, 0, 0))
        lamp.rotation_euler = (-(d + side * -0.55 + Vector((0, 0, 0.75))).normalized()).to_track_quat('-Z', 'Y').to_euler()
        path = os.path.join(here, f'side-{name}.png')
        sc.render.filepath = path + '.raw.png'
        bpy.ops.render.render(write_still=True)
        im = bpy.data.images.load(path + '.raw.png')
        px = np.empty(size * size * 4, 'f')
        im.pixels.foreach_get(px)
        px = px.reshape(size, size, 4)
        bpy.data.images.remove(im)
        os.remove(path + '.raw.png')
        alpha = px[..., 3].copy()
        px[..., :3] = px[..., :3] * px[..., 3:] + np.array((0.42, 0.52, 0.66), 'f') * (1 - px[..., 3:])
        px[..., 3] = 1
        im = bpy.data.images.new('hm_side', size, size)
        im.pixels.foreach_set(px.ravel())
        im.filepath_raw = path
        im.file_format = 'PNG'
        im.save()
        bpy.data.images.remove(im)
        one = {'side': name, 'file': f'side-{name}.png'}
        if not zoom and name in ('front', 'back', 'left', 'right'):
            one['mask'] = mask_of(alpha[::-1] > 0.5, cam.data.ortho_scale / size)
        out.append(one)
    bpy.data.objects.remove(cam)
    bpy.data.objects.remove(lamp)
    return out


def mask_of(m, mm):
    """The outline as rows (top first) of bits in hex, cut to the model, at most MASK_ROWS rows; mm = mm per cell."""
    rows, cols = np.where(m.any(1))[0], np.where(m.any(0))[0]
    if not len(rows):
        return None
    m = m[rows[0]:rows[-1] + 1, cols[0]:cols[-1] + 1]
    k = max(1, math.ceil(m.shape[0] / MASK_ROWS))
    if k > 1:
        h, w = m.shape[0] // k * k, m.shape[1] // k * k
        m = m[:h, :w].reshape(h // k, k, w // k, k).mean((1, 3)) > 0.5
    return {'w': int(m.shape[1]), 'h': int(m.shape[0]), 'mm': float(mm * k), 'rows': [np.packbits(row).tobytes().hex() for row in m]}


def load_refs(here, refs, most=200):
    """The user's pictures, small, as RGBA bytes (top row first): code cuts the subject out and compares the outlines."""
    import base64
    out = []
    for ref in refs or []:
        path = os.path.join(here, os.path.basename(str(ref.get('file', ''))))
        if not os.path.isfile(path):
            continue
        try:
            im = bpy.data.images.load(path)
        except RuntimeError:
            continue
        w, h = im.size
        if not w or not h:
            bpy.data.images.remove(im)
            continue
        px = np.empty(w * h * 4, 'f')
        im.pixels.foreach_get(px)
        bpy.data.images.remove(im)
        px = px.reshape(h, w, 4)[::-1]
        k = max(1, math.ceil(max(w, h) / most))
        px = px[::k, ::k]
        out.append({'side': ref.get('side'), 'w': int(px.shape[1]), 'h': int(px.shape[0]), 'rgba': base64.b64encode((np.clip(px, 0, 1) * 255).astype('u1').tobytes()).decode()})
    return out


def main():
    job_path = sys.argv[sys.argv.index('--') + 1]
    with open(job_path, encoding='utf-8') as f:
        job = json.load(f)
    here = os.path.dirname(os.path.abspath(job_path))
    result = {'ok': False}
    notes = []
    try:
        for o in list(bpy.data.objects):
            bpy.data.objects.remove(o)
        OPTS['asIs'] = job.get('asIs')  # only looked at: closing the seams of a jointed figure made 1.7 million triangles of it
        OPTS['earlier'] = os.path.join(here, job['earlier']) if job.get('earlier') else None
        OPTS['earlierHeight'] = job.get('earlierHeight')
        OPTS['fit'] = job.get('fit')
        OPTS['files'] = {str(k): os.path.join(here, str(v)) for k, v in (job.get('files') or {}).items()}
        src = job['script']
        try:
            tree = ast.parse(src, SCRIPT)
        except SyntaxError as e:
            mended = late_positions(src) if 'positional argument follows' in str(e.msg) else None
            try:
                tree = ast.parse(mended, SCRIPT) if mended else None
            except SyntaxError as e2:
                raise ModelError(f'line {e2.lineno}: {e2.msg}')
            if not tree:
                raise ModelError(f'line {e.lineno}: {e.msg}')
        check(tree)
        calls = [n.func.id for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)]
        OPTS['jointed'] = {k.value for n in ast.walk(tree) if isinstance(n, ast.Call) and getattr(n.func, 'id', '') == 'joint'
                           for v in [*n.args, *[w.value for w in n.keywords if w.arg == 'at']] for k in ast.walk(v) if isinstance(k, ast.Constant) and isinstance(k.value, str)}
        OPTS['living'] = 'creature' in calls or 'mascot' in calls
        OPTS['figure_script'] = OPTS['living'] or 'blend' in calls
        # With two figures nobody knows whose hat it is: then only what is measured counts.
        OPTS['worn'] = calls.count('creature') == 1 and ('wear' in calls or 'hat' in calls)
        random.seed(1)
        if hm_steps and job.get('steps'):
            hm_steps.start(here, globals(), HELPERS)
            if 'bpy.' in src:
                # Plain Blender code has no helper to report it: look after every line of it.
                tree.body = [x for n in tree.body for x in (n, ast.copy_location(ast.Expr(ast.copy_location(ast.Call(ast.copy_location(ast.Name('_look', ast.Load()), n), [ast.copy_location(ast.Constant(n.lineno), n)], []), n)), n))]
        import builtins
        said = lambda *a, **k: notes.append(' '.join(str(x) for x in a)[:300]) if len(notes) < 200 else None
        safe = {k: v for k, v in vars(builtins).items() if k not in NO_NAMES or k == '__import__'}
        safe['print'] = said
        globals()['print'] = said
        name_late(tree)
        # ear = ear("ear", …) and then ear(…) once more: a call of a helper is always the helper, whatever the parts are named.
        own = {n.name for n in ast.walk(tree) if isinstance(n, ast.FunctionDef)} | {t.id for n in ast.walk(tree) if isinstance(n, ast.Assign) and isinstance(n.value, ast.Lambda) for t in n.targets if isinstance(t, ast.Name)}
        for n in ast.walk(tree):
            if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id in HELPERS and n.func.id not in own:
                n.func.id = '_do_' + n.func.id
        ns = {'__builtins__': safe, '__name__': '__main__', 'bpy': bpy, 'bmesh': bmesh, 'math': math, 'random': random, 'Vector': Vector, 'Matrix': Matrix, 'pi': math.pi, 'sin': math.sin, 'cos': math.cos, 'radians': math.radians, 'sqrt': math.sqrt, **{k.upper(): k for k in COLOURS}, **HELPERS, **{'_do_' + k: f for k, f in HELPERS.items()}, '_point': P, '_look': lambda line: hm_steps.tick('script', line)}
        globals()['HEAD_TURNS'] = bool(re.search(r'''\bjoint\([^\n]*["'][^"'\n]*(?:head|neck)''', src, re.I))
        exec(compile(tree, SCRIPT, 'exec'), ns)
        double_eyes()
        whole_body(src)
        equip()
        if hm_steps:
            hm_steps.tick('equip')
        objs = finish(job.get('fit'))
        result['shown'] = inspect(objs)
        result['joints'] = check_joints(objs) + LEFT_OUT
        for j in result['joints']:
            if not j['ok']:
                fault('joint', j['name'], j['fault'])
        result['faults'] = FAULTS[:12]
        real = objs
        names = [o.name for o in objs]
        result['rig'] = rig(objs, src) if JOINTS and (BENDS or 'blend' in (job.get('formats') or [])) else []
        if BENDS and result['rig']:
            objs = posed(objs, job.get('fit'))
        if hm_steps:
            hm_steps.tick('finish', only=objs, last=True)
        result['parts'] = [{**facts(o), 'name': n} for o, n in zip(objs, names)]
        span = [max(p['bbox_max'][i] for p in result['parts']) - min(p['bbox_min'][i] for p in result['parts']) for i in range(3)]
        if max(span) > 20000:
            raise ModelError(f'the model is {max(span) / 1000:.0f} metres big: 1 unit is 1 mm')
        if sum(p['faces'] for p in result['parts']) > 3_000_000:
            raise ModelError('the model has more than 3 million triangles: use fewer copies or less detail')
        want = job.get('formats') or ['glb', 'stl']
        out = lambda f: os.path.join(here, 'model.' + f)
        if 'stl' in want:
            write_stl(out('stl'), objs)
        if '3mf' in want:
            write_3mf(out('3mf'), objs)
        result['profile'] = profile_of(objs)
        if job.get('preview', True):
            render(os.path.join(here, 'preview.png'), objs)
        if job.get('views'):
            result['sides'] = render_sides(here, objs, [str(s) for s in job['views']][:6], zoom=job.get('zoom'))
        if job.get('refs'):
            result['refs'] = load_refs(here, job['refs'])
        copies = [o for o in objs if o not in real]
        if 'blend' in want:
            for o in copies:
                bpy.context.scene.collection.objects.unlink(o)
            for o in real:
                o.hide_render = False
                o.hide_set(False)
            bpy.context.scene.unit_settings.scale_length = 0.001
            bpy.context.scene.unit_settings.length_unit = 'MILLIMETERS'
            bpy.ops.wm.save_as_mainfile(filepath=out('blend'), compress=True, copy=True)
        # The other files hold the figure as it stands, without the skeleton.
        if result['rig']:
            for o in list(bpy.data.objects):
                if o.type == 'ARMATURE' or (copies and o in real):
                    bpy.data.objects.remove(o)
            for o in objs:
                o.modifiers.clear()
                o.parent = None
            for o, n in zip(copies, names):
                if o.name not in bpy.context.scene.collection.objects:
                    bpy.context.scene.collection.objects.link(o)
                o.name = n
        if 'obj' in want:
            bpy.ops.wm.obj_export(filepath=out('obj'), export_materials=False, forward_axis='Y', up_axis='Z')
            with open(out('obj'), 'rb') as f:
                body = f.read()
            with open(out('obj'), 'wb') as f:
                f.write(OBJ_MARK + b'\n' + body)
        if 'glb' in want:
            for o in objs:
                o.data.transform(Matrix.Scale(0.001, 4))
            bpy.ops.export_scene.gltf(filepath=out('glb'), export_format='GLB', export_yup=True, export_apply=False)
        result['ok'] = True
    except ModelError as e:
        line = script_line(e)
        msg = str(e)
        result['error'] = msg if not line or msg.startswith('line ') else f'line {line}: {msg}'
    except SyntaxError as e:  # what only shows when it is compiled (a name given twice)
        result['error'] = f'line {e.lineno}: {e.msg}'
    except MemoryError:
        result['error'] = 'the model needs too much memory: use fewer copies or less detail'
    except Exception as e:  # noqa: BLE001 - the AI gets the line and the message
        line = script_line(e)
        result['error'] = (f'line {line}: ' if line else '') + f'{type(e).__name__}: {e}'
        if not line:
            result['system'] = True
            traceback.print_exc()
    if hm_steps:
        at = re.match(r'line (\d+)', result.get('error') or '')
        hm_steps.end(result.get('error'), int(at[1]) if at else None)
    # "tooth.001 was hidden…" twelve times is one line: same words, one count.
    lines = {}
    for n in notes:
        if n.startswith('HM-NOTE '):
            who, _, what = n[8:].partition(' ')
            key = (who.split('.')[0], ''.join(c for c in what if not c.isdigit()))
        else:
            what, key = n, n
        lines.setdefault(key, []).append(n.replace('HM-NOTE ', ''))
    result['notes'] = [v[0] if len(v) == 1 else f'{len(v)} x {k[0] if isinstance(k, tuple) else "note"}, e.g. {v[0]}' for k, v in lines.items()]
    with open(os.path.join(here, 'result.json'), 'w', encoding='utf-8') as f:
        json.dump(result, f)


def script_line(e):
    lines = [f.lineno for f in traceback.extract_tb(e.__traceback__) if f.filename == SCRIPT]
    return lines[-1] if lines else None


main()
