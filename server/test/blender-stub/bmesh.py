# R287: the part of bmesh that hm_blender.py uses to build shapes. See bpy.py for what is only pretended.
import math
import types
from mathutils import Vector


class BMVert:
    def __init__(self, co): self.co, self.link_faces, self.index = Vector(co), [], -1


class BMEdge:
    def __init__(self, a, b): self.verts, self.link_faces = (a, b), []
    is_boundary = property(lambda s: len(s.link_faces) == 1)


class BMFace:
    def __init__(self, bm, vs): self.bm, self.verts, self.material_index, self.own = bm, list(vs), 0, None

    @property
    def edges(self):
        if self.own is None:
            self.bm.edges
        return self.own


class _Seq(list):
    make = None
    def new(self, *a): return self.make(*a)
    def ensure_lookup_table(self): pass


class BMesh:
    def __init__(self):
        self.verts, self.faces = _Seq(), _Seq()
        self.verts.make, self.faces.make = self._vert, self._face

    def _vert(self, co):
        v = BMVert(co)
        v.index = len(self.verts)
        self.verts.append(v)
        return v

    def _face(self, vs):
        f = BMFace(self, vs)
        for v in vs:
            v.link_faces.append(f)
        self.faces.append(f)
        return f

    @property
    def edges(self):
        out = {}
        for f in self.faces:
            f.own = []
            for a, b in zip(f.verts, f.verts[1:] + f.verts[:1]):
                k = frozenset((id(a), id(b)))
                e = out.get(k) or out.setdefault(k, BMEdge(a, b))
                e.link_faces.append(f)
                f.own.append(e)
        return list(out.values())

    def from_mesh(self, me):
        vs = [self.verts.new(v.co) for v in me.vertices]
        for p in me.polygons:
            self.faces.new([vs[i] for i in p.vertices]).material_index = p.material_index

    def to_mesh(self, me):
        for i, v in enumerate(self.verts):
            v.index = i
        me.set([v.co.copy() for v in self.verts], [[v.index for v in f.verts] for f in self.faces], [f.material_index for f in self.faces])

    def free(self): pass


new = BMesh


def _recalc(bm, faces):
    """Every loose shell the same way round, then outward."""
    edges = {}
    faces = list(faces)
    for f in faces:
        for a, b in zip(f.verts, f.verts[1:] + f.verts[:1]):
            edges.setdefault(frozenset((id(a), id(b))), []).append(f)
    seen = set()
    for f0 in faces:
        if id(f0) in seen:
            continue
        seen.add(id(f0))
        shell, todo = [f0], [f0]
        while todo:
            f = todo.pop()
            for a, b in zip(f.verts, f.verts[1:] + f.verts[:1]):
                for g in edges[frozenset((id(a), id(b)))]:
                    if id(g) in seen:
                        continue
                    i = next(k for k, v in enumerate(g.verts) if v is a)
                    if g.verts[(i + 1) % len(g.verts)] is b:
                        g.verts.reverse()
                    seen.add(id(g))
                    shell.append(g)
                    todo.append(g)
        vol = 0.0
        for f in shell:
            for i in range(1, len(f.verts) - 1):
                vol += f.verts[0].co.dot(f.verts[i].co.cross(f.verts[i + 1].co))
        if vol < 0:
            for f in shell:
                f.verts.reverse()


def _cube(bm, size=1):
    v = [bm.verts.new((x * size / 2, y * size / 2, z * size / 2)) for x in (-1, 1) for y in (-1, 1) for z in (-1, 1)]
    for q in ((0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)):
        bm.faces.new([v[i] for i in q])
    return {'verts': v}


def _sphere(bm, u_segments=8, v_segments=8, radius=1):
    # Coarser than asked: every ray looks at every triangle here.
    n, m = min(u_segments, 16), min(v_segments, 10)
    rings = [[bm.verts.new((0, 0, -radius))]]
    for j in range(1, m):
        r, z = radius * math.sin(math.pi * j / m), -radius * math.cos(math.pi * j / m)
        rings.append([bm.verts.new((r * math.cos(2 * math.pi * i / n), r * math.sin(2 * math.pi * i / n), z)) for i in range(n)])
    rings.append([bm.verts.new((0, 0, radius))])
    for a, b in zip(rings, rings[1:]):
        for i in range(n):
            k = (i + 1) % n
            bm.faces.new([a[0], b[k], b[i]] if len(a) == 1 else [a[i], a[k], b[0]] if len(b) == 1 else [a[i], a[k], b[k], b[i]])
    return {'verts': [v for r in rings for v in r]}


def _transform(bm, matrix, verts):
    for v in list(verts):
        v.co = matrix @ v.co


def _delete(bm, geom, context):
    gone = {id(g) for g in geom}
    faces = [f for f in bm.faces if not (id(f) in gone if context == 'FACES' else any(id(v) in gone for v in f.verts))]
    bm.verts[:] = [v for v in bm.verts if context == 'FACES' or id(v) not in gone]
    bm.faces[:] = faces


def _doubles(bm, verts, dist):
    at, to = {}, {}
    for v in bm.verts:
        k = tuple(round(c / max(dist, 1e-9)) for c in v.co)
        to[id(v)] = at.setdefault(k, v)
    keep = []
    for f in bm.faces:
        vs = [to[id(v)] for v in f.verts]
        vs = [v for i, v in enumerate(vs) if v is not vs[i - 1]]
        if len(vs) > 2:
            f.verts = vs
            keep.append(f)
    bm.faces[:] = keep
    bm.verts[:] = list(at.values())


def _reverse(bm, faces):
    for f in faces:
        f.verts.reverse()


def _fill(bm, edges, sides=0):
    """Every open ring gets one lid."""
    way = {}
    for e in edges:
        f = e.link_faces[0]
        a, b = e.verts
        i = next(k for k, v in enumerate(f.verts) if v is a)
        if f.verts[(i + 1) % len(f.verts)] is b:
            a, b = b, a
        way[id(a)] = (a, b)
    while way:
        _, (a, b) = way.popitem()
        ring = [a]
        while id(b) in way:
            ring.append(b)
            b = way.pop(id(b))[1]
        if len(ring) > 2 and b is a:
            bm.faces.new(ring)


ops = types.SimpleNamespace(recalc_face_normals=_recalc, create_cube=_cube, create_uvsphere=_sphere, transform=_transform, delete=_delete, remove_doubles=_doubles, reverse_faces=_reverse, holes_fill=_fill,
                            bevel=lambda *a, **k: None, dissolve_degenerate=lambda *a, **k: None, bisect_plane=lambda *a, **k: None)
