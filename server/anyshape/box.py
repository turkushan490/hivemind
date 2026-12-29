"""The closed box of Code-Any-Shape: runs the program the model wrote, or draws a mesh the way the model wants to see it.

Started by services/anyShape.ts like hm_blender.py: the unprivileged build user, an empty environment, its own temporary
folder, a time limit and the turn's stop. The program is read first (no imports, no files, no Python internals) and then
run by GeoFunc in Blender as a Python module, inside GeoFunc's own fence too when this kernel has it.

job.json:    {"what": "run", "program": text, "bpy": folder} or {"what": "draw", "mesh": file, "bpy": folder, "threads": n}
result.json: {"ok": true, "fence": bool} with out.glb, or out.png; else {"ok": false, "error": text}
"""
import ast
import json
import os
import subprocess
import sys

NO_NAMES = {'open', 'exec', 'eval', 'compile', '__import__', 'globals', 'locals', 'vars', 'input', 'breakpoint', 'getattr', 'setattr', 'delattr', 'bpy', 'os', 'sys', 'subprocess', 'ctypes', 'socket', 'shutil', 'pathlib', 'importlib', '__builtins__', '__loader__', '__spec__'}


def refuse(text):
    """Why this program is not run, or None."""
    try:
        tree = ast.parse(text)
    except (SyntaxError, ValueError) as e:
        return f'the program is not valid Python: {e}'
    if not any(isinstance(n, ast.FunctionDef) and n.name == 'geometry' for n in tree.body):
        return 'the program has no geometry()'
    for n in ast.walk(tree):
        line = getattr(n, 'lineno', 0)
        if isinstance(n, ast.Import) and any(a.name != 'math' for a in n.names) or isinstance(n, ast.ImportFrom) and n.module != 'math':
            return f'line {line}: an import is not allowed'
        if isinstance(n, ast.Name) and n.id in NO_NAMES:
            return f'line {line}: {n.id} is not allowed'
        if isinstance(n, ast.Attribute) and n.attr.startswith('_'):
            return f'line {line}: {n.attr} is not allowed'
        if isinstance(n, ast.Constant) and isinstance(n.value, str) and '__' in n.value:
            return f'line {line}: this text is not allowed'
    return None


def run(job, here):
    no = refuse(job['program'])
    if no:
        return {'ok': False, 'error': no}
    import geofunc
    out = os.path.join(here, 'out.glb')
    how = dict(seed_key='hivemind', runtime='bpy', bpy_home=job['bpy'], timeout=job.get('timeout', 240), mem_gb=12, strict=False)
    fence = True
    try:
        r = geofunc.run(job['program'], out, **how)
        why = '' if r.get('ok') else str(r.get('error'))
    except Exception as e:
        r, why = {'ok': False}, f'{type(e).__name__}: {e}'
    if not r.get('ok') and any(w in why.lower() for w in ('landlock', 'seccomp')):
        # This kernel has no second fence: the box around us and refuse() are the same ones our own scripts have.
        fence = False
        r = geofunc.run(job['program'], out, sandbox=False, **how)
        why = '' if r.get('ok') else str(r.get('error'))
    return {'ok': True, 'fence': fence} if r.get('ok') and os.path.isfile(out) else {'ok': False, 'error': why or 'no shape came out'}


def draw(job, here):
    import code_any_shape
    script = os.path.join(os.path.dirname(code_any_shape.__file__), 'blender', 'render_canonical.py')
    out = os.path.join(here, 'out.png')
    p = subprocess.run([os.path.join(job['bpy'], 'venv', 'bin', 'python3'), '-I', '-B', script, '--', '--in', os.path.join(here, job['mesh']), '--out', out, '--device', 'CPU', '--threads', str(job.get('threads', 4))], capture_output=True, text=True)
    if os.path.isfile(out):
        return {'ok': True}
    said = [x for x in (p.stdout + '\n' + p.stderr).splitlines() if x.strip()]
    return {'ok': False, 'error': next((x[len('CAS_RENDER_ERROR '):] for x in said if x.startswith('CAS_RENDER_ERROR ')), said[-1] if said else 'no picture came out')}


def main():
    here = os.path.dirname(os.path.abspath(sys.argv[1]))
    with open(sys.argv[1], encoding='utf-8') as f:
        job = json.load(f)
    try:
        r = run(job, here) if job['what'] == 'run' else draw(job, here)
    except Exception as e:
        r = {'ok': False, 'error': f'{type(e).__name__}: {e}'}
    if r.get('error'):
        r['error'] = str(r['error']).strip()[-400:]
    with open(os.path.join(here, 'result.json'), 'w', encoding='utf-8') as f:
        json.dump(r, f)


if __name__ == '__main__':
    main()
