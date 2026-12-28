# R287: BVHTree in numpy: the triangles in little heaps with a box each, only the heaps in the way are looked at.
import numpy as np
from . import Vector

FAR = 1e18


class BVHTree:
    @staticmethod
    def FromPolygons(verts, polys):
        t = BVHTree()
        co = np.array([tuple(v) for v in verts], 'd').reshape(-1, 3)
        ix = np.array([tuple(p) for p in polys], 'i').reshape(-1, 3)
        t.t = co[ix]
        heaps, todo = [], [np.arange(len(ix))]
        mid = t.t.mean(1) if len(ix) else co
        while todo:
            k = todo.pop()
            if len(k) <= 24:
                heaps.append(k)
                continue
            m = mid[k]
            k = k[np.argsort(m[:, int(np.ptp(m, axis=0).argmax())])]
            todo += [k[:len(k) // 2], k[len(k) // 2:]]
        t.heaps = heaps
        t.hlo = np.array([t.t[k].min((0, 1)) for k in heaps if len(k)]).reshape(-1, 3)
        t.hhi = np.array([t.t[k].max((0, 1)) for k in heaps if len(k)]).reshape(-1, 3)
        t.a, t.u, t.v = t.t[:, 0], t.t[:, 1] - t.t[:, 0], t.t[:, 2] - t.t[:, 0]
        n = np.cross(t.u, t.v)
        t.n = n / np.maximum(np.linalg.norm(n, axis=1), 1e-20)[:, None]
        t.lo, t.hi = t.t.min(1), t.t.max(1)
        return t

    def ray_cast(self, p, d, most=FAR):
        p, d = np.array(tuple(p)), np.array(tuple(d))
        d = d / max(1e-20, np.linalg.norm(d))
        if not len(self.t):
            return None, None, None, None
        dd = np.where(np.abs(d) < 1e-12, 1e-12, d)
        x, y = (self.hlo - 1e-6 - p) / dd, (self.hhi + 1e-6 - p) / dd
        far = np.maximum(x, y).min(1)
        hit = np.nonzero((np.minimum(x, y).max(1) <= far) & (far >= 0))[0]
        if not len(hit):
            return None, None, None, None
        k = np.concatenate([self.heaps[i] for i in hit])
        eu, ev, ea = self.u[k], self.v[k], self.a[k]
        h = np.cross(d, ev)
        det = np.einsum('ij,ij->i', eu, h)
        f = 1 / np.where(np.abs(det) < 1e-14, np.inf, det)
        s = p - ea
        u = f * np.einsum('ij,ij->i', s, h)
        q = np.cross(s, eu)
        v = f * (q @ d)
        t = f * np.einsum('ij,ij->i', ev, q)
        ok = (np.abs(det) >= 1e-14) & (u >= -1e-9) & (v >= -1e-9) & (u + v <= 1 + 1e-9) & (t > 1e-9) & (t <= most)
        if not ok.any():
            return None, None, None, None
        i = int(np.where(ok, t, np.inf).argmin())
        return Vector(p + d * t[i]), Vector(self.n[k[i]]), int(k[i]), float(t[i])

    def find_nearest(self, p, most=FAR):
        p = np.array(tuple(p))
        # Only triangles whose box can be the nearest.
        if not len(self.t):
            return None, None, None, None
        box = np.linalg.norm(np.maximum(0, np.maximum(self.hlo - p, p - self.hhi)), axis=1)
        least = np.linalg.norm(self.t[self.heaps[int(box.argmin())]] - p, axis=2).min()
        hit = np.nonzero(box <= min(least, most) + 1e-9)[0]
        if not len(hit):
            return None, None, None, None
        k = np.concatenate([self.heaps[i] for i in hit])
        a, u, v, n = self.a[k], self.u[k], self.v[k], self.n[k]
        w = p - a
        q = p - n * np.einsum('ij,ij->i', w, n)[:, None]
        r = q - a
        uu, vv, uv = (u * u).sum(1), (v * v).sum(1), (u * v).sum(1)
        ru, rv = (r * u).sum(1), (r * v).sum(1)
        den = np.maximum(uu * vv - uv * uv, 1e-30)
        s, t = (ru * vv - rv * uv) / den, (rv * uu - ru * uv) / den
        inside = (s >= 0) & (t >= 0) & (s + t <= 1)
        best = np.where(inside[:, None], q, 1e9)
        dist = np.where(inside, np.linalg.norm(q - p, axis=1), np.inf)
        for b, e in ((a, u), (a, v), (a + u, v - u)):
            x = np.clip(((p - b) * e).sum(1) / np.maximum((e * e).sum(1), 1e-30), 0, 1)
            c = b + e * x[:, None]
            m = np.linalg.norm(c - p, axis=1)
            best = np.where((m < dist)[:, None], c, best)
            dist = np.minimum(dist, m)
        i = int(dist.argmin())
        if dist[i] > most:
            return None, None, None, None
        return Vector(best[i]), Vector(n[i]), int(k[i]), float(dist[i])

    def overlap(self, o):
        """Do the skins cross? An edge of the one goes through a triangle of the other."""
        lo, hi = np.maximum(self.lo.min(0), o.lo.min(0)), np.minimum(self.hi.max(0), o.hi.max(0))
        if (lo > hi).any():
            return []
        for x, y in ((self, o), (o, self)):
            t = x.t[((x.lo <= hi) & (x.hi >= lo)).all(1)]
            ys = np.nonzero(((y.lo <= hi) & (y.hi >= lo)).all(1))[0]
            if not len(ys):
                return []
            for i in range(3):
                for p, q in zip(t[:, i], t[:, (i + 1) % 3]):
                    d = q - p
                    h = np.cross(d, y.v[ys])
                    det = (y.u[ys] * h).sum(1)
                    f = 1 / np.where(np.abs(det) < 1e-14, np.inf, det)
                    s = p - y.a[ys]
                    u = f * (s * h).sum(1)
                    w = np.cross(s, y.u[ys])
                    v = f * (w @ d)
                    m = f * (y.v[ys] * w).sum(1)
                    if ((np.abs(det) >= 1e-14) & (u >= 0) & (v >= 0) & (u + v <= 1) & (m >= 0) & (m <= 1)).any():
                        return [(0, 0)]
        return []
