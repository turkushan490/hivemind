# HiveMind print finishing (R195). Runs inside Blender (4.5, background, its own process; see services/printReady.ts).
# In: job.json next to this file: {"input": "model.glb" | "model.stl", "height": mm, "bed": [x, y, z] mm,
#      "minWall": mm, "play": mm, "formats": ["stl", "3mf"]}.
# It turns a model made from a picture into something a printer takes: one closed solid, loose crumbs removed, on the bed
# at the exact height, a flat base (a little cut off the feet, or a low round plinth), parts thinner than the minimum
# wall pushed outward as far as it goes, what is still thin reported, and a model bigger than the bed split into parts
# with alignment pins (a peg on one side, a hole with play on the other). Out: part-<n>.stl (+ print.3mf) and
# result.json with the numbers before and after. It only reads its own job folder and writes into it.
import json
import math
import os
import sys
import traceback
import zipfile

import bmesh
import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree

MAX_TRIS = 400_000


class PrintError(Exception):
    pass


def link(me, name):
    o = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(o)
    return o


def clear():
    for o in list(bpy.data.objects):
        bpy.data.objects.remove(o)


def load(path):
    """The model as ONE mesh object, every node's placement baked in (GLB keeps its own scale: fixed later)."""
    clear()
    if path.lower().endswith(('.glb', '.gltf')):
        bpy.ops.import_scene.gltf(filepath=path)
    elif path.lower().endswith('.stl'):
        bpy.ops.wm.stl_import(filepath=path)
    else:
        raise PrintError('only GLB or STL can be finished')
    bm = bmesh.new()
    for o in [o for o in bpy.data.objects if o.type == 'MESH']:
        me = o.data.copy()
        me.transform(o.matrix_world)
        bm.from_mesh(me)
        bpy.data.meshes.remove(me)
    clear()
    if not bm.faces:
        raise PrintError('the file has no shape')
    for layer in list(bm.loops.layers.uv):
        bm.loops.layers.uv.remove(layer)
    # Corners at the same place are one corner (a GLB splits them at texture seams): else nothing is ever closed.
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-6 * max(1e-9, max((max(v.co[i] for v in bm.verts) - min(v.co[i] for v in bm.verts)) for i in range(3))))
    me = bpy.data.meshes.new('model')
    bm.to_mesh(me)
    bm.free()
    me.materials.clear()
    return link(me, 'model')


def arrays(me):
    me.calc_loop_triangles()
    co = np.empty(len(me.vertices) * 3, 'f')
    me.vertices.foreach_get('co', co)
    ix = np.empty(len(me.loop_triangles) * 3, 'i')
    me.loop_triangles.foreach_get('vertices', ix)
    return co.reshape(-1, 3).astype('d'), ix.reshape(-1, 3)


def bounds(o):
    co, _ = arrays(o.data)
    return co.min(0), co.max(0)


def open_edges(me):
    bm = bmesh.new()
    bm.from_mesh(me)
    n = sum(1 for e in bm.edges if not e.is_manifold)
    bm.free()
    return n


def labels_of(n, edges):
    """Which loose piece each vertex belongs to (union by pointer jumping, all in numpy)."""
    lab = np.arange(n)
    if not len(edges):
        return lab
    a, b = edges[:, 0], edges[:, 1]
    for _ in range(400):
        m = np.minimum(lab[a], lab[b])
        old = lab.copy()
        np.minimum.at(lab, a, m)
        np.minimum.at(lab, b, m)
        lab = lab[lab]
        lab = lab[lab]
        if np.array_equal(old, lab):
            break
    return lab


def pieces(o):
    """[(label, volume (signed), triangles, lo, hi)] biggest first, and the vertex labels."""
    me = o.data
    co, ix = arrays(me)
    ed = np.empty(len(me.edges) * 2, 'i')
    me.edges.foreach_get('vertices', ed)
    lab = labels_of(len(co), ed.reshape(-1, 2))
    tl = lab[ix[:, 0]]
    t = co[ix]
    vol = np.einsum('ij,ij->i', t[:, 0], np.cross(t[:, 1], t[:, 2])) / 6
    out = []
    for l in np.unique(tl):
        sel = tl == l
        pts = t[sel].reshape(-1, 3)
        out.append((int(l), float(vol[sel].sum()), int(sel.sum()), pts.min(0), pts.max(0)))
    out.sort(key=lambda p: -abs(p[1]))
    return out, lab


def contact(o, tol=0.3):
    """Area (mm²) of downward faces within tol of the lowest point: what stands flat on the bed."""
    co, ix = arrays(o.data)
    t = co[ix]
    z0 = co[:, 2].min()
    low = t[:, :, 2].max(1) - z0 <= tol
    n = np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0])
    a = np.linalg.norm(n, axis=1)
    down = n[:, 2] < -0.9 * np.maximum(a, 1e-12)
    return float((a[low & down] / 2).sum())


def facts(o):
    co, ix = arrays(o.data)
    t = co[ix]
    vol = float(np.einsum('ij,ij->i', t[:, 0], np.cross(t[:, 1], t[:, 2])).sum() / 6)
    lo, hi = co.min(0), co.max(0)
    ps, _ = pieces(o)
    return {'triangles': int(len(ix)), 'openEdges': open_edges(o.data), 'pieces': len(ps), 'size': [round(float(x), 2) for x in hi - lo],
            'volumeMm3': round(abs(vol), 1), 'baseMm2': round(contact(o), 1)}


def scale_to(o, height):
    lo, hi = bounds(o)
    k = height / max(1e-9, hi[2] - lo[2])
    c = np.array(((lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2]))
    co = np.empty(len(o.data.vertices) * 3, 'f')
    o.data.vertices.foreach_get('co', co)
    co = (co.reshape(-1, 3) - c) * k
    o.data.vertices.foreach_set('co', co.astype('f').ravel())
    o.data.update()
    return k


def apply_all(o):
    dg = bpy.context.evaluated_depsgraph_get()
    me = bpy.data.meshes.new_from_object(o.evaluated_get(dg))
    o.modifiers.clear()
    old = o.data
    o.data = me
    bpy.data.meshes.remove(old)


def remesh(o, voxel):
    m = o.modifiers.new('r', 'REMESH')
    m.mode = 'VOXEL'
    m.voxel_size = voxel
    m.use_smooth_shade = False
    apply_all(o)


def decimate(o, max_tris):
    o.data.calc_loop_triangles()
    n = len(o.data.loop_triangles)
    if n <= max_tris:
        return
    m = o.modifiers.new('d', 'DECIMATE')
    m.ratio = max_tris / n
    m.use_collapse_triangulate = True
    apply_all(o)


def keep_vertices(o, keep):
    bm = bmesh.new()
    bm.from_mesh(o.data)
    bm.verts.ensure_lookup_table()
    bmesh.ops.delete(bm, geom=[v for v in bm.verts if not keep[v.index]], context='VERTS')
    bm.to_mesh(o.data)
    bm.free()
    o.data.update()


def drop_crumbs(o):
    """Loose crumbs and inside-out shells (voids) go; real separate pieces stay and are counted."""
    ps, lab = pieces(o)
    if len(ps) <= 1:
        return 0, len(ps)
    total = sum(abs(p[1]) for p in ps)
    big = abs(ps[0][1])
    gone = {p[0] for p in ps[1:] if p[1] <= 0 or abs(p[1]) < max(0.002 * total, 0.01 * big) or p[2] < 40}
    if gone:
        keep_vertices(o, ~np.isin(lab, list(gone)))
    return len(gone), len(ps) - len(gone)


def overlapping(ps):
    for i in range(len(ps)):
        for j in range(i + 1, len(ps)):
            if np.all(ps[i][3] <= ps[j][4]) and np.all(ps[j][3] <= ps[i][4]):
                return True
    return False


def bisect_bm(src_me, axis, at, keep_above):
    """A copy of the mesh cut by a plane, the cut closed with a flat cap. Returns (mesh, cap area, cap triangles 3D)."""
    bm = bmesh.new()
    bm.from_mesh(src_me)
    no = Vector((0, 0, 0))
    no[axis] = 1
    co = Vector((0, 0, 0))
    co[axis] = at
    geom = bm.verts[:] + bm.edges[:] + bm.faces[:]
    bmesh.ops.bisect_plane(bm, geom=geom, plane_co=co, plane_no=no, dist=1e-5, clear_inner=keep_above, clear_outer=not keep_above)
    rim = [e for e in bm.edges if e.is_boundary and all(abs(v.co[axis] - at) < 1e-3 for v in e.verts)]
    caps = []
    if rim:
        r = bmesh.ops.triangle_fill(bm, use_beauty=True, use_dissolve=False, edges=rim, normal=-no if keep_above else no)
        caps = [f for f in r['geom'] if isinstance(f, bmesh.types.BMFace)]
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    area = sum(f.calc_area() for f in caps)
    tris = [[tuple(v.co) for v in f.verts] for f in caps if len(f.verts) == 3]
    me = bpy.data.meshes.new('cut')
    bm.to_mesh(me)
    bm.free()
    return me, area, tris


def swap_mesh(o, me):
    old = o.data
    o.data = me
    bpy.data.meshes.remove(old)


def flat_base(o, height, steps):
    """Enough to stand on: first 0.5-2 mm off the lowest point, else a low round plinth under it."""
    lo, hi = bounds(o)
    foot = (hi[0] - lo[0]) * (hi[1] - lo[1])
    need = max(20.0, 0.03 * foot)
    have = contact(o)
    if have >= need:
        steps.append(f'it already stands on a flat base of {have / 100:.1f} cm²')
        return 'enough'
    for cut in (0.5, 1.0, 1.5, 2.0):
        me, area, _ = bisect_bm(o.data, 2, lo[2] + cut, True)
        if area >= need:
            swap_mesh(o, me)
            steps.append(f'flat base added: {cut:g} mm cut off the bottom, it now stands on {area / 100:.1f} cm²')
            return 'cut'
        bpy.data.meshes.remove(me)
    # A plinth: 1 mm off the feet (flat caps), sunk 0.4 mm into a low disc that reaches past the feet.
    me, _, _ = bisect_bm(o.data, 2, lo[2] + 1.0, True)
    swap_mesh(o, me)
    co, _ = arrays(o.data)
    z0 = co[:, 2].min()
    low = co[co[:, 2] <= z0 + 0.12 * (co[:, 2].max() - z0)][:, :2]
    mid = low.mean(0)
    r = float(np.linalg.norm(low - mid, axis=1).max()) + 3.0
    r = max(r, 0.3 * min(hi[0] - lo[0], hi[1] - lo[1]))
    ph = min(4.0, max(2.0, 0.03 * height))
    shift = Vector((0, 0, ph - 0.4 - z0))
    for v in o.data.vertices:
        v.co += shift
    o.data.update()
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=96, radius1=r, radius2=r - min(1.0, ph * 0.3), depth=ph)
    bmesh.ops.translate(bm, verts=bm.verts, vec=Vector((mid[0], mid[1], ph / 2)))
    pm = bpy.data.meshes.new('plinth')
    bm.to_mesh(pm)
    bm.free()
    if not boolean(o, link(pm, 'plinth'), 'UNION'):
        raise PrintError('the plinth could not be joined to the model')
    steps.append(f'flat base added: a round plinth {ph:.1f} mm high and {2 * r:.0f} mm across (the feet had too little to stand on)')
    return 'plinth'


def boolean(o, other, how):
    m = o.modifiers.new('b', 'BOOLEAN')
    m.operation = how
    m.solver = 'EXACT'
    m.object = other
    try:
        apply_all(o)
    finally:
        bpy.data.objects.remove(other)
    return len(o.data.polygons) > 0


def thickness(o, min_wall):
    """Per vertex: how far a ray into the material goes before it leaves again (the local wall)."""
    me = o.data
    bm = bmesh.new()
    bm.from_mesh(me)
    bm.normal_update()
    tree = BVHTree.FromBMesh(bm)
    out = np.full(len(bm.verts), np.inf)
    nor = np.zeros((len(bm.verts), 3))
    for v in bm.verts:
        n = v.normal
        if n.length < 0.5:
            continue
        nor[v.index] = n
        hit = tree.ray_cast(v.co - n * 1e-3, -n, min_wall * 3)
        if hit[0] is not None:
            out[v.index] = hit[3]
    bm.free()
    return out, nor


def thicken(o, min_wall, steps, notes):
    """Pushes both sides of a too thin wall outward (half the shortfall each, a few rounds), as far as it goes."""
    first, _ = thickness(o, min_wall)
    thin0 = int((first < min_wall).sum())
    if not thin0:
        steps.append(f'no wall is thinner than {min_wall:g} mm')
        return 0.0, ''
    for _ in range(3):
        t, nor = thickness(o, min_wall)
        bad = t < min_wall
        if not bad.any():
            break
        push = np.where(bad, np.minimum((min_wall - t) / 2 + 0.03, 0.6), 0.0)
        co = np.empty(len(o.data.vertices) * 3, 'f')
        o.data.vertices.foreach_get('co', co)
        co = co.reshape(-1, 3) + nor * push[:, None]
        o.data.vertices.foreach_set('co', co.astype('f').ravel())
        o.data.update()
    t, _ = thickness(o, min_wall)
    bad = t < min_wall
    share = float(bad.mean())
    where = ''
    if bad.any():
        co, _ = arrays(o.data)
        z = co[bad, 2]
        lo, hi = co[:, 2].min(), co[:, 2].max()
        a, b = np.percentile(z, 10), np.percentile(z, 90)
        where = f'{100 * (a - lo) / max(1e-9, hi - lo):.0f}-{100 * (b - lo) / max(1e-9, hi - lo):.0f}% of the height'
    fixed = thin0 - int(bad.sum())
    steps.append(f'thin parts thickened toward {min_wall:g} mm ({fixed} of {thin0} thin spots fixed)' if fixed > 0 else 'thin parts found; they could not be thickened')
    if bad.any():
        notes.append(f'still thinner than {min_wall:g} mm: about {100 * share:.1f}% of the surface, mostly at {where}')
    return share, where


def inside_cap(p, tris2):
    x, y = p
    for (a, b, c) in tris2:
        d = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1])
        if abs(d) < 1e-12:
            continue
        l1 = ((b[1] - c[1]) * (x - c[0]) + (c[0] - b[0]) * (y - c[1])) / d
        l2 = ((c[1] - a[1]) * (x - c[0]) + (a[0] - c[0]) * (y - c[1])) / d
        if l1 >= 0 and l2 >= 0 and l1 + l2 <= 1:
            return True
    return False


def pin_spots(tris3, axis, area):
    """Up to two pin places on a cut face where a pin with 1.2 mm of material around it fits."""
    if not tris3:
        return [], 0
    u, w = [i for i in range(3) if i != axis]
    tris2 = [[(p[u], p[w]) for p in t] for t in tris3]
    pts = np.array([q for t in tris2 for q in t])
    r = float(min(4.0, max(1.5, 0.06 * math.sqrt(max(area, 1e-9)))))
    mid = pts.mean(0)
    cov = np.cov((pts - mid).T) if len(pts) > 2 else np.eye(2)
    vals, vecs = np.linalg.eigh(cov)
    d = vecs[:, int(np.argmax(vals))]
    span = float(np.abs((pts - mid) @ d).max())

    def fits(c):
        ring = [(c[0] + (r + 1.2) * math.cos(k * math.pi / 6), c[1] + (r + 1.2) * math.sin(k * math.pi / 6)) for k in range(12)]
        return inside_cap(c, tris2) and all(inside_cap(q, tris2) for q in ring)

    for f in (0.45, 0.35, 0.25):
        pair = [mid + d * span * f, mid - d * span * f]
        if np.linalg.norm(pair[0] - pair[1]) >= 3 * r and all(fits(c) for c in pair):
            return [(float(c[0]), float(c[1])) for c in pair], r
    return ([(float(mid[0]), float(mid[1]))], r) if fits(mid) else ([], r)


def cylinder_obj(spots, axis, at, r, a, b):
    """Cylinders along the cut axis at the 2D spots, from at+a to at+b."""
    u, w = [i for i in range(3) if i != axis]
    bm = bmesh.new()
    for s in spots:
        vs = bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=32, radius1=r, radius2=r, depth=b - a)['verts']
        for v in vs:
            p = v.co.copy()  # made along z: z becomes the cut axis
            q = Vector((0, 0, 0))
            q[u], q[w], q[axis] = p.x + s[0], p.y + s[1], p.z + at + (a + b) / 2
            v.co = q
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new('pins')
    bm.to_mesh(me)
    bm.free()
    return link(me, 'pins')


def split(o, bed, play, steps, notes):
    """Bigger than the bed: cut into parts, each fits; pins join every two neighbours (hole = pin + play all round)."""
    lo, hi = bounds(o)
    size = hi - lo
    flat_fits = lambda s: (s[0] <= bed[0] and s[1] <= bed[1]) or (s[0] <= bed[1] and s[1] <= bed[0])
    if flat_fits(size) and size[2] <= bed[2]:
        if not (size[0] <= bed[0] and size[1] <= bed[1]):
            notes.append('turn it 90 degrees on the bed: it only fits that way')
        return [o]
    parts = [o]
    pinned = 0
    unpinned = 0
    for axis in (2, 0, 1):
        limit = bed[2] if axis == 2 else (bed[0] if axis == 0 else bed[1])
        if size[axis] <= limit:
            continue
        n = int(math.ceil(size[axis] / (limit * 0.96)))
        cuts = [lo[axis] + size[axis] * k / n for k in range(1, n)]
        nxt = []
        for p in parts:
            rest = p
            for at in cuts:
                plo, phi = bounds(rest)
                if not (plo[axis] + 1 < at < phi[axis] - 1):
                    continue
                low_me, area, tris = bisect_bm(rest.data, axis, at, False)
                up_me, _, _ = bisect_bm(rest.data, axis, at, True)
                bpy.data.objects.remove(rest)
                low, up = link(low_me, 'part'), link(up_me, 'part')
                spots, r = pin_spots(tris, axis, area)
                if spots:
                    depth = min(2.5 * r, 8.0)
                    boolean(low, cylinder_obj(spots, axis, at, r, -depth, depth), 'UNION')
                    boolean(up, cylinder_obj(spots, axis, at, r + play, -0.01, depth + 0.5), 'DIFFERENCE')
                    pinned += len(spots)
                else:
                    unpinned += 1
                nxt.append(low)
                rest = up
            nxt.append(rest)
        parts = nxt
        lo = np.min([bounds(p)[0] for p in parts], 0)
        hi = np.max([bounds(p)[1] for p in parts], 0)
        size = hi - lo
    steps.append(f'split into {len(parts)} parts that each fit the {bed[0]:g} x {bed[1]:g} x {bed[2]:g} mm bed' + (f', with {pinned} alignment pin{"s" if pinned != 1 else ""} ({play:g} mm play)' if pinned else ''))
    if unpinned:
        notes.append(f'{unpinned} cut{"s have" if unpinned != 1 else " has"} no pin: the cut face is too small or thin for one; line those parts up by eye')
    return parts


def write_stl(path, o):
    co, ix = arrays(o.data)
    t = co[ix].astype('<f4')
    n = np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0])
    n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-20)
    rec = np.zeros(len(t), dtype=[('n', '<f4', 3), ('v', '<f4', (3, 3)), ('a', '<u2')])
    rec['n'], rec['v'] = n, t
    with open(path, 'wb') as f:
        f.write(b'HiveMind print ready (Blender), mm'.ljust(80, b' '))
        f.write(np.uint32(len(t)).tobytes())
        f.write(rec.tobytes())


def write_3mf(path, objs):
    parts, items = [], []
    for k, o in enumerate(objs, 1):
        co, ix = arrays(o.data)
        v = ''.join('<vertex x="%.4f" y="%.4f" z="%.4f"/>' % tuple(p) for p in co.tolist())
        t = ''.join('<triangle v1="%d" v2="%d" v3="%d"/>' % tuple(p) for p in ix.tolist())
        parts.append(f'<object id="{k}" type="model" name="part-{k}"><mesh><vertices>{v}</vertices><triangles>{t}</triangles></mesh></object>')
        items.append(f'<item objectid="{k}"/>')
    model = f'<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>{"".join(parts)}</resources><build>{"".join(items)}</build></model>'
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>')
        z.writestr('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="r0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>')
        z.writestr('3D/3dmodel.model', model)


def on_bed(o):
    lo, hi = bounds(o)
    c = np.array(((lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2]))
    co = np.empty(len(o.data.vertices) * 3, 'f')
    o.data.vertices.foreach_get('co', co)
    o.data.vertices.foreach_set('co', (co.reshape(-1, 3) - c).astype('f').ravel())
    o.data.update()


def finish(job, here):
    height = float(job['height'])
    if not (1 <= height <= 5000):
        raise PrintError('the height must be between 1 and 5000 mm')
    bed = [float(x) for x in (job.get('bed') or (220, 220, 250))][:3]
    min_wall = float(job.get('minWall', 1.2))
    play = float(job.get('play', 0.2))
    steps, notes = [], []
    o = load(os.path.join(here, os.path.basename(job['input'])))
    scale_to(o, height)
    before = facts(o)
    # One closed solid: a voxel remesh only when the surface is open or pieces overlap (it costs a little detail).
    ps, _ = pieces(o)
    total = sum(abs(q[1]) for q in ps)
    if before['openEdges'] or overlapping([p for p in ps if abs(p[1]) > 0.002 * total]):
        voxel = min(0.5, max(0.12, height / 600))
        remesh(o, voxel)
        steps.append(f'made into one closed solid (voxels of {voxel:.2f} mm)')
    decimate(o, MAX_TRIS)
    gone, kept = drop_crumbs(o)
    if gone:
        steps.append(f'removed {gone} loose crumb{"s" if gone != 1 else ""}')
    if kept > 1:
        notes.append(f'{kept - 1} separate piece{"s remain" if kept > 2 else " remains"} that do{"" if kept > 2 else "es"} not touch the main body')
    bm = bmesh.new()
    bm.from_mesh(o.data)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(o.data)
    bm.free()
    on_bed(o)
    base = flat_base(o, height, steps)
    scale_to(o, height)
    on_bed(o)
    thin_share, thin_where = thicken(o, min_wall, steps, notes)
    scale_to(o, height)
    on_bed(o)
    whole = facts(o)
    parts = split(o, bed, play, steps, notes)
    files = []
    for k, p in enumerate(parts, 1):
        if len(parts) > 1:
            on_bed(p)
        name = f'part-{k}.stl'
        write_stl(os.path.join(here, name), p)
        lo, hi = bounds(p)
        files.append({'file': name, 'size': [round(float(x), 2) for x in hi - lo], 'openEdges': open_edges(p.data)})
    out = {'ok': True, 'before': before, 'after': whole, 'base': base, 'thin': {'minWall': min_wall, 'share': round(thin_share, 4), 'where': thin_where},
           'parts': files, 'bed': bed, 'steps': steps, 'notes': notes}
    if '3mf' in (job.get('formats') or []):
        try:
            write_3mf(os.path.join(here, 'print.3mf'), parts)
            out['threemf'] = 'print.3mf'
        except Exception as e:  # noqa: BLE001 - the STL is what counts
            notes.append(f'no 3MF: {e}')
    return out


def main():
    job_path = sys.argv[sys.argv.index('--') + 1]
    here = os.path.dirname(os.path.abspath(job_path))
    try:
        with open(job_path, encoding='utf-8') as f:
            job = json.load(f)
        result = finish(job, here)
    except PrintError as e:
        result = {'ok': False, 'error': str(e)}
    except MemoryError:
        result = {'ok': False, 'error': 'the model needs too much memory to finish'}
    except Exception as e:  # noqa: BLE001 - the reason goes back to the chat
        traceback.print_exc()
        result = {'ok': False, 'error': f'{type(e).__name__}: {e}'[:400]}
    with open(os.path.join(here, 'result.json'), 'w', encoding='utf-8') as f:
        json.dump(result, f)


if __name__ == '__main__':
    main()
