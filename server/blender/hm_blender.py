# R192: 3D models with Blender (tool make_3d_model). Started by services/blender.ts as
#   blender --background --factory-startup --python hm_blender.py -- <job.json>
# It reads the AI's script (plain Python, 1 unit = 1 mm, Z up, front = -Y), checks it, runs it with the modelling helpers
# below, and writes the files (glb, stl, 3mf, obj, blend), a four-view picture and result.json next to the job.
# The script runs as the unprivileged build user in its own folder; the import list is a second fence, not the only one.
import ast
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

SCRIPT = 'model.py'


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


# ---- Small tools ---------------------------------------------------------------------------------------------------

COLOURS = {
    'white': (0.9, 0.9, 0.9), 'black': (0.03, 0.03, 0.03), 'grey': (0.42, 0.42, 0.42), 'gray': (0.42, 0.42, 0.42), 'silver': (0.65, 0.66, 0.68),
    'red': (0.75, 0.06, 0.05), 'green': (0.08, 0.45, 0.12), 'blue': (0.06, 0.2, 0.7), 'yellow': (0.92, 0.7, 0.05), 'orange': (0.9, 0.32, 0.03),
    'purple': (0.35, 0.12, 0.55), 'pink': (0.9, 0.4, 0.55), 'brown': (0.28, 0.14, 0.06), 'beige': (0.75, 0.62, 0.45), 'gold': (0.8, 0.55, 0.12),
    'cream': (0.88, 0.8, 0.62), 'tan': (0.6, 0.42, 0.25), 'cyan': (0.05, 0.6, 0.7), 'teal': (0.03, 0.38, 0.38), 'lime': (0.4, 0.75, 0.08),
    'navy': (0.03, 0.06, 0.25), 'maroon': (0.35, 0.03, 0.05), 'magenta': (0.75, 0.08, 0.5), 'violet': (0.45, 0.2, 0.7), 'skin': (0.82, 0.55, 0.42),
}
DEFAULT_COLOUR = (0.5, 0.56, 0.64)
PARTS = []  # the names the script made, in order
OPTS = {'earlier': None}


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
        return DEFAULT_COLOUR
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
    o.data.transform(m)
    return o


# ---- Helpers the script uses ---------------------------------------------------------------------------------------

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


def ball(name, at, size, color=None, turn=None):
    at = vec(at, 'at')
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


def frames(pts):
    """A direction and two side vectors per point, without sudden twists."""
    n = len(pts)
    tan = [((pts[min(i + 1, n - 1)] - pts[max(i - 1, 0)]).normalized() or Vector((0, 0, 1))) for i in range(n)]
    up = Vector((0, 0, 1)) if abs(tan[0].z) < 0.9 else Vector((0, 1, 0))
    u = tan[0].cross(up).normalized()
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


def limb(name, points, *rest, radii=None, color=None, round_ends=True, segments=28):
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
    if len(rs) != len(pts):
        raise ModelError(f'limb: {len(pts)} points need {len(pts)} radii (or one number, or [start, end]), not {len(rs)}')
    if max(rs) <= 0:
        raise ModelError('limb: a radius must be above 0')
    for a, b in zip(pts, pts[1:]):
        if (a - b).length < 1e-4:
            raise ModelError('limb: two points after each other are the same')
    pts, rs = curve_points(pts, rs, 10)
    fr = frames(pts)
    ring = lambda c, u, v, r: [c + (u * math.cos(a) + v * math.sin(a)) * r for a in (2 * math.pi * k / segments for k in range(segments))]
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
    return grid_solid(rows, name, color)


def cylinder(name, start, end, r, r2=None, color=None):
    a, b = vec(start, 'start'), vec(end, 'end')
    r = num(r, 'r')
    r2 = r if r2 is None else num(r2, 'r2')
    if (b - a).length < 1e-4 or max(r, r2) <= 0:
        raise ModelError('cylinder needs two different points and a radius above 0')
    t = (b - a).normalized()
    u = t.orthogonal().normalized()
    v = t.cross(u)
    ring = lambda c, rr: [c] if rr < 0.02 else [c + (u * math.cos(k) + v * math.sin(k)) * rr for k in (2 * math.pi * i / 64 for i in range(64))]
    return grid_solid([ring(a, r), ring(b, r2)], name, color)


def cone(name, start, end, r, r2=0, color=None):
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
    o.data.transform(Matrix.Translation(vec(by, 'by')))
    return o


def turn(part, degrees, about=None):
    return turned(bake(obj(part)), degrees, about)


def scale(part, factor, about=None):
    o = bake(obj(part))
    f = Vector((factor,) * 3) if isinstance(factor, (int, float)) else vec(factor, 'factor')
    if min(abs(x) for x in f) < 1e-6:
        raise ModelError('scale: a factor of 0 makes the part vanish')
    lo, hi = bounds(o)
    c = vec(about, 'about') if about is not None else (lo + hi) / 2
    o.data.transform(Matrix.Translation(c) @ Matrix.Diagonal((*f, 1)) @ Matrix.Translation(-c))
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
    return link(o.data.copy(), name or o.name)


def mirror(part, name=None, axis='x'):
    """A copy on the other side of the middle (x = 0)."""
    o = copy(part, name)
    i = {'x': 0, 'y': 1, 'z': 2}.get(str(axis).lower())
    if i is None:
        raise ModelError('mirror: axis is "x", "y" or "z"')
    o.data.transform(Matrix.Diagonal([-1 if k == i else 1 for k in range(3)] + [1]))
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
        weld(o)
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


def join(name, *parts):
    """One solid with the exact shapes and hard seams (technical parts)."""
    xs = [bake(p) for p in wanted(parts)]
    if not xs:
        raise ModelError('join(name, part, part, …) needs parts')
    # Teeth, eyes and claws on a blended skin (thousands of faces): set on it, as in a blend.
    small = []
    if len(xs[0].data.polygons) > 8000:
        size = max(bounds(xs[0])[1] - bounds(xs[0])[0])
        small = [x for x in xs[1:] if max(bounds(x)[1] - bounds(x)[0]) < size * 0.1]
    if len(xs) > 1 + len(small):
        boolean(xs[0], [x for x in xs[1:] if x not in small], 'UNION')
    if small:
        set_on(xs[0], small)
    for x in xs[1:]:
        drop(x)
    xs[0].name = str(name).replace(' ', '_')[:50]
    PARTS.append(xs[0].name)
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


def attach(xs):
    """Parts that hang loose before a blend: each loose group goes to the nearest part and sinks into it."""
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
        for s in rest:
            for i in s:
                vs = list(xs[i].data.vertices)
                for v in vs[::max(1, len(vs) // 150)]:
                    for j in main:
                        c, n, _, d = trees[j].find_nearest(v.co, best[0] if best else 1e9)
                        if c is not None and (best is None or d < best[0]):
                            best = (d, c - v.co, s, i, j)
        d, step, s, i, j = best
        thin = min(boxes[i][1] - boxes[i][0])
        step = step + (step.normalized() if step.length > 1e-6 else Vector((0, 0, -1))) * max(0.4, min(thin * 0.45, 4))
        for k in s:
            xs[k].data.transform(Matrix.Translation(step))
            trees[k], boxes[k] = tree_of(xs[k]), bounds(xs[k])
        if d > 0.3:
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
    for x in details:
        lo, hi = bounds(x)
        c = (lo + hi) / 2
        inside = [is_inside(v.co, tree) for v in x.data.vertices]
        hit, n, _, d = tree.find_nearest(c)
        half = max(0.2, min(hi - lo) / 2)
        if all(inside):
            x.data.transform(Matrix.Translation(hit + n * half * 0.35 - c))
            say(f'{x.name} was hidden inside the model: moved {d:.0f} mm to the surface')
        elif not any(inside):
            v = min((v.co for v in x.data.vertices), key=lambda p: tree.find_nearest(p)[3])
            hit, n, _, d = tree.find_nearest(v)
            x.data.transform(Matrix.Translation(hit - v - n * half * 0.7))
            if d > 0.3:
                say(f'{x.name} did not touch the model: moved {d:.0f} mm onto it. Give a better place if that is wrong')
    pour(o, details)


def wanted(parts):
    """The parts of a blend or join, once each. eye = left; eye = right; blend(eye, eye): the left one is meant too."""
    xs = flat_list(parts)
    out = list(dict.fromkeys(xs))
    base = lambda o: o.name.split('.')[0]
    twice = {base(x) for x in xs if isinstance(x, bpy.types.Object) and xs.count(x) > 1}
    for n in list(PARTS):
        o = bpy.data.objects.get(n)
        if o and o not in out and base(o) in twice:
            out.append(o)
    return out


def blend(name, *parts, soft=None, detail=1.0):
    """One smooth skin over all parts (animals, figures, organic things): soft = how round the seams get, in mm."""
    xs = [bake(p) for p in wanted(parts)]
    if not xs:
        raise ModelError('blend(name, part, part, …) needs parts')
    ends = [bounds(x) for x in xs]
    whole = Vector([max(b[1][i] for b in ends) - min(b[0][i] for b in ends) for i in range(3)]).length
    small = [x for x, b in zip(xs, ends) if max(b[1] - b[0]) < whole * 0.1]
    if len(small) < len(xs):
        xs = [x for x in xs if x not in small]
    else:
        small = []
    if len(xs) > 1:
        attach(xs)
    box_ = [bounds(x) for x in xs]
    lo = Vector([min(b[0][i] for b in box_) for i in range(3)])
    hi = Vector([max(b[1][i] for b in box_) for i in range(3)])
    size = (hi - lo).length
    thin = min(min(b[1][i] - b[0][i] for i in range(3)) for b in box_)
    voxel = max(size / 420, min(size / 170, max(thin / 5, size / 420))) / max(0.4, min(1.6, float(detail)))
    soft = size * 0.012 if soft is None else max(0, num(soft, 'soft'))
    # Which part (and which of its colours) is nearest, for the colours of the new skin.
    trees = []
    for x in xs:
        x.data.calc_loop_triangles()
        trees.append((BVHTree.FromPolygons([v.co.copy() for v in x.data.vertices], [tuple(t.vertices) for t in x.data.loop_triangles]), [t.material_index for t in x.data.loop_triangles], [m for m in x.data.materials] or [material(None)]))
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
    even_borders(o)
    if small:
        set_on(o, small)
    me.shade_smooth()
    me.set_sharp_from_angle(angle=math.radians(50))
    me.update()
    for x in xs + small:
        drop(x)
    o.name = str(name).replace(' ', '_')[:50]
    PARTS.append(o.name)
    return o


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
    return o


HELPERS = {f.__name__: f for f in (box, ball, limb, cylinder, cone, tube, ring, lathe, plate, text3d, mesh, gear, thread, move, turn, scale, fit, copy, mirror, cut, hole, join, blend, color, paint, hollow, keep_solid, round_edges, ring_of, row_of, earlier)}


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
        weld(o)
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
                o.data.transform(Matrix.Scale(k, 4))
            if abs(k - 1) > 0.01:
                say(f'the script made it {hi - lo:.0f} mm in {side}; code scaled the whole model to the asked {mm:g} mm')
        break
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
        OPTS['earlier'] = os.path.join(here, job['earlier']) if job.get('earlier') else None
        OPTS['earlierHeight'] = job.get('earlierHeight')
        src = job['script']
        try:
            tree = ast.parse(src, SCRIPT)
        except SyntaxError as e:
            raise ModelError(f'line {e.lineno}: {e.msg}')
        check(tree)
        random.seed(1)
        import builtins
        said = lambda *a, **k: notes.append(' '.join(str(x) for x in a)[:300]) if len(notes) < 200 else None
        safe = {k: v for k, v in vars(builtins).items() if k not in NO_NAMES or k == '__import__'}
        safe['print'] = said
        globals()['print'] = said
        ns = {'__builtins__': safe, '__name__': '__main__', 'bpy': bpy, 'bmesh': bmesh, 'math': math, 'random': random, 'Vector': Vector, 'Matrix': Matrix, 'pi': math.pi, 'sin': math.sin, 'cos': math.cos, 'radians': math.radians, 'sqrt': math.sqrt, **HELPERS}
        exec(compile(tree, SCRIPT, 'exec'), ns)
        objs = finish(job.get('fit'))
        result['parts'] = [facts(o) for o in objs]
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
        if job.get('preview', True):
            render(os.path.join(here, 'preview.png'), objs)
        if 'blend' in want:
            bpy.context.scene.unit_settings.scale_length = 0.001
            bpy.context.scene.unit_settings.length_unit = 'MILLIMETERS'
            bpy.ops.wm.save_as_mainfile(filepath=out('blend'), compress=True, copy=True)
        if 'obj' in want:
            bpy.ops.wm.obj_export(filepath=out('obj'), export_materials=False, forward_axis='Y', up_axis='Z')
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
