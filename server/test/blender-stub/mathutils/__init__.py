# R287: the small part of Blender's mathutils that hm_blender.py uses, in plain Python, so its measuring and placing can be
# tried on a machine without Blender (test/r287.test.ts). See ../bpy.py for what is only pretended.
import math


class Vector:
    __slots__ = ('v',)

    def __init__(self, v=(0, 0, 0)):
        self.v = [float(x) for x in v]

    x = property(lambda s: s.v[0], lambda s, q: s.v.__setitem__(0, float(q)))
    y = property(lambda s: s.v[1], lambda s, q: s.v.__setitem__(1, float(q)))
    z = property(lambda s: s.v[2], lambda s, q: s.v.__setitem__(2, float(q)))

    def __len__(self): return len(self.v)
    def __iter__(self): return iter(self.v)
    def __getitem__(self, i): return self.v[i]
    def __setitem__(self, i, q): self.v[i] = float(q)
    def __add__(self, o): return Vector([a + b for a, b in zip(self.v, o)])
    def __radd__(self, o): return Vector([a + b for a, b in zip(self.v, o)])
    def __sub__(self, o): return Vector([a - b for a, b in zip(self.v, o)])
    def __rsub__(self, o): return Vector([b - a for a, b in zip(self.v, o)])
    def __mul__(self, k): return Vector([a * k for a in self.v])
    __rmul__ = __mul__
    def __truediv__(self, k): return Vector([a / k for a in self.v])
    def __neg__(self): return Vector([-a for a in self.v])
    def __eq__(self, o): return isinstance(o, Vector) and self.v == o.v
    def __hash__(self): return hash(tuple(self.v))
    def __repr__(self): return f'Vector({tuple(round(a, 3) for a in self.v)})'
    def dot(self, o): return sum(a * b for a, b in zip(self.v, o))
    def cross(self, o): return Vector((self.v[1] * o[2] - self.v[2] * o[1], self.v[2] * o[0] - self.v[0] * o[2], self.v[0] * o[1] - self.v[1] * o[0]))
    def copy(self): return Vector(self.v)
    @property
    def length(self): return math.sqrt(sum(a * a for a in self.v))

    def normalized(self):
        n = self.length
        return Vector([a / n for a in self.v]) if n > 1e-12 else Vector([0] * len(self.v))

    def normalize(self): self.v = self.normalized().v

    def orthogonal(self):
        i = min(range(3), key=lambda k: abs(self.v[k]))
        return self.cross([1 if k == i else 0 for k in range(3)])

    def rotation_difference(self, o):
        return _Turn(self.normalized(), o.normalized())


class _Turn:
    def __init__(self, a, b): self.a, self.b = a, b

    def to_matrix(self):
        a, b = self.a, self.b
        c, w = a.dot(b), a.cross(b)
        if w.length < 1e-9:
            return Matrix.Identity(3) if c > 0 else Matrix.Rotation(math.pi, 3, a.orthogonal().normalized())
        return Matrix.Rotation(math.atan2(w.length, c), 3, w.normalized())


class Matrix:
    __slots__ = ('m',)

    def __init__(self, rows): self.m = [[float(x) for x in r] for r in rows]

    @staticmethod
    def Identity(n): return Matrix([[1 if i == j else 0 for j in range(n)] for i in range(n)])
    @staticmethod
    def Translation(v): return Matrix([[1, 0, 0, v[0]], [0, 1, 0, v[1]], [0, 0, 1, v[2]], [0, 0, 0, 1]])
    @staticmethod
    def Diagonal(v): return Matrix([[v[i] if i == j else 0 for j in range(len(v))] for i in range(len(v))])
    @staticmethod
    def Scale(k, n): return Matrix([[(k if i < 3 else 1) if i == j else 0 for j in range(n)] for i in range(n)])

    @staticmethod
    def Rotation(a, n, axis):
        x, y, z = {'X': (1, 0, 0), 'Y': (0, 1, 0), 'Z': (0, 0, 1)}[axis] if isinstance(axis, str) else axis
        c, s, t = math.cos(a), math.sin(a), 1 - math.cos(a)
        r = [[t * x * x + c, t * x * y - s * z, t * x * z + s * y], [t * x * y + s * z, t * y * y + c, t * y * z - s * x], [t * x * z - s * y, t * y * z + s * x, t * z * z + c]]
        return Matrix(r) if n == 3 else Matrix(r).to_4x4()

    def __matmul__(self, o):
        n = len(self.m)
        if isinstance(o, Matrix):
            return Matrix([[sum(self.m[i][k] * o.m[k][j] for k in range(n)) for j in range(n)] for i in range(n)])
        return Vector([sum(self.m[i][k] * o[k] for k in range(3)) + (self.m[i][3] if n == 4 else 0) for i in range(3)])

    def __eq__(self, o): return isinstance(o, Matrix) and self.m == o.m
    def __getitem__(self, i): return self.m[i]
    def to_3x3(self): return Matrix([r[:3] for r in self.m[:3]])
    def to_4x4(self): return Matrix([[*r[:3], 0] for r in self.m[:3]] + [[0, 0, 0, 1]])
    def transposed(self): return Matrix(list(zip(*self.m)))

    def determinant(self):
        m = self.m
        return m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])

    def inverted(self):
        import numpy as np
        return Matrix(np.linalg.inv(np.array(self.m)).tolist())
