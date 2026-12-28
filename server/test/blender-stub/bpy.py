# R287: a stand-in for Blender's bpy, only for test/r287.test.ts: enough to run hm_blender.py from the script to result.json
# (formats: stl, no pictures) and see where parts go and what is measured. REAL here: shapes, places, sizes, skins, colours
# per part. ONLY PRETENDED: a boolean UNION and a blend put the shells in each other without melting them, a DIFFERENCE
# takes nothing away, a remesh, smooth or bevel changes nothing. So it says nothing about what those do in Blender itself.
from types import SimpleNamespace as Bag
import numpy as np
from mathutils import Matrix, Vector


class Material:
    def __init__(self, name):
        self.name, self.diffuse_color, self.use_nodes = name, (0, 0, 0, 1), False
        slot = lambda: Bag(default_value=None)
        inputs = {k: slot() for k in ('Base Color', 'Roughness', 'Metallic')}
        self.node_tree = Bag(nodes={'Principled BSDF': Bag(inputs=inputs)})


class _Vert:
    def __init__(self, co, i): self.co, self.index, self.normal = Vector(co), i, Vector((0, 0, 0))


class _Poly:
    def __init__(self, me, vs, m): self.me, self.vertices, self.material_index = me, list(vs), m
    def _n(self):
        c = [self.me.vertices[i].co for i in self.vertices]
        n = Vector((0, 0, 0))
        for i in range(1, len(c) - 1):
            n = n + (c[i] - c[0]).cross(c[i + 1] - c[0])
        return n
    normal = property(lambda s: s._n().normalized())
    area = property(lambda s: s._n().length / 2)
    center = property(lambda s: sum((s.me.vertices[i].co for i in s.vertices), Vector()) / len(s.vertices))


class _Seq(list):
    def __init__(self, items, get=None, put=None): super().__init__(items); self.get_, self.put_ = get or {}, put or {}
    def foreach_get(self, k, out): out[:] = np.array(self.get_[k](), 'd').ravel()
    def foreach_set(self, k, v): self.put_[k](v)


class _Attrs(dict):
    def new(self, name, kind, domain):
        self[name] = Bag(data=[Bag(value=0) for _ in range(self.n)])
        return self[name]


class Mesh:
    def __init__(self, name):
        self.name, self.materials = name, []
        self.set([], [], [])

    def set(self, co, faces, mats):
        self.vertices = _Seq([_Vert(c, i) for i, c in enumerate(co)], {'co': lambda: [tuple(v.co) for v in self.vertices], 'normal': lambda: np.zeros((len(self.vertices), 3))}, {'co': self._co})
        self.polygons = _Seq([_Poly(self, f, m) for f, m in zip(faces, mats)], {'center': lambda: [tuple(p.center) for p in self.polygons]}, {'material_index': self._mi})
        self.attributes = _Attrs()
        self.attributes.n = len(co)
        self._edges = None

    def _co(self, v):
        for q, c in zip(self.vertices, np.array(v).reshape(-1, 3).tolist()):
            q.co = Vector(c)

    def _mi(self, v):
        for p, m in zip(self.polygons, v):
            p.material_index = int(m)

    def _wire(self):
        if self._edges is None:
            at, loops = {}, []
            for p in self.polygons:
                for a, b in zip(p.vertices, p.vertices[1:] + p.vertices[:1]):
                    loops.append(at.setdefault((min(a, b), max(a, b)), len(at)))
            self._edges = (list(at), loops)
        return self._edges
    edges = property(lambda s: _Seq([Bag(vertices=e) for e in s._wire()[0]], {'vertices': lambda: s._wire()[0]}))
    loops = property(lambda s: _Seq(s._wire()[1], {'edge_index': lambda: s._wire()[1]}))

    def calc_loop_triangles(self):
        t = [(p.vertices[0], p.vertices[i], p.vertices[i + 1], p.material_index) for p in self.polygons for i in range(1, len(p.vertices) - 1)]
        self.loop_triangles = _Seq([Bag(vertices=x[:3], material_index=x[3]) for x in t], {'vertices': lambda: [x[:3] for x in t]})

    def transform(self, m):
        for v in self.vertices:
            v.co = m @ v.co

    def copy(self):
        n = data.meshes.new(self.name)
        n.set([v.co for v in self.vertices], [p.vertices for p in self.polygons], [p.material_index for p in self.polygons])
        n.materials[:] = self.materials
        for k, a in self.attributes.items():
            n.attributes[k] = Bag(data=[Bag(value=d.value) for d in a.data])
        return n

    def flip_normals(self):
        for p in self.polygons:
            p.vertices.reverse()
        self._edges = None

    def as_pointer(self): return id(self)
    def update(self): pass
    def shade_smooth(self): pass
    def set_sharp_from_angle(self, angle=0): pass


class _Mods(list):
    def new(self, name, kind):
        m = Bag(name=name, type=kind, object=None, operation='')
        self.append(m)
        return m


class Object(dict):
    type = 'MESH'
    __hash__ = object.__hash__
    __eq__ = object.__eq__

    def __init__(self, name, me):
        super().__init__()
        self._name, self.data, self.modifiers, self.parent = name, me, _Mods(), None
        self.matrix_world, self.hide_render, self._hide = Matrix.Identity(4), False, False
        self.users_collection = []

    def _rename(self, n):
        data.objects.d.pop(self._name, None)
        self._name = data.objects.free(n)
        data.objects.d[self._name] = self
    name = property(lambda s: s._name, _rename)
    def evaluated_get(self, _): return self
    def hide_get(self): return self._hide
    def hide_set(self, v): self._hide = v


class _Store:
    def __init__(self, make): self.d, self.make = {}, make
    def free(self, n):
        k, i = n, 0
        while k in self.d:
            i += 1
            k = f'{n}.{i:03d}'
        return k
    def new(self, name, *a):
        k = self.free(name)
        x = self.d[k] = self.make(k, *a)
        return x
    def get(self, k): return self.d.get(k)
    def keys(self): return list(self.d)
    def __iter__(self): return iter(list(self.d.values()))
    def __getitem__(self, k): return self.d[k]
    def remove(self, x):
        for k, v in list(self.d.items()):
            if v is x:
                del self.d[k]


class _Meshes(_Store):
    def new_from_object(self, o, **_):
        me = o.data.copy()
        for m in o.modifiers:
            if m.type == 'BOOLEAN' and m.operation == 'UNION':
                n, k = len(me.vertices), len(me.materials)
                x = m.object.data
                mats = list(me.materials) + list(x.materials)
                me.set([v.co for v in me.vertices] + [v.co for v in x.vertices], [p.vertices for p in me.polygons] + [[i + n for i in p.vertices] for p in x.polygons], [p.material_index for p in me.polygons] + [p.material_index + k for p in x.polygons])
                me.materials[:] = mats
        return me


data = Bag(objects=_Store(Object), meshes=_Meshes(Mesh), materials=_Store(Material))
_link = Bag(link=lambda o: None, unlink=lambda o: None)
_scene = Bag(collection=Bag(objects=_link), objects=data.objects)
context = Bag(scene=_scene, view_layer=Bag(update=lambda: None), evaluated_depsgraph_get=lambda: None)
types = Bag(Object=Object)
