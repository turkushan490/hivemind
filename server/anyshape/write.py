"""Code-Any-Shape 4B (github.com/dyfcalid/code-any-shape, Apache 2.0): one picture of an object in, a GeoFunc program out.

Runs in its own Python environment (services/anyShape.ts installs it), one process per picture, so the graphics card is
free again when it ends. It only WRITES the program; box.py runs it, in the closed box.

stdin:  {"model": folder, "picture": path, "needMb": 11000}
stdout: JSON lines: {"event": "log", "text"} ... then {"event": "done", "program", "tokens", "finish", "note", "loadS", "writeS"}
        or {"event": "error", "text", "code"?}
"""
import json
import sys
import time


def emit(**o):
    sys.stdout.write(json.dumps(o) + '\n')
    sys.stdout.flush()


def main():
    job = json.loads(sys.stdin.read())
    import torch
    if not torch.cuda.is_available():
        return emit(event='error', code='gpu', text='no graphics card can be used here')
    free = torch.cuda.mem_get_info()[0] // 1024 ** 2
    if free < job.get('needMb', 0):
        return emit(event='error', code='room', text=f'only {free} MB free on the graphics card')
    from code_any_shape.images import prepare_image
    from code_any_shape.model import CodeAnyShape
    picture, note = prepare_image(job['picture'])
    t0 = time.time()
    emit(event='log', text='Loading Code-Any-Shape 4B…')
    m = CodeAnyShape(job['model'], device='cuda')
    t1 = time.time()
    emit(event='log', text='Writing a first 3D program from the picture…')
    g = m.generate(picture)
    emit(event='done', program=g.text, tokens=g.n_tokens, finish=g.finish, note=note, loadS=round(t1 - t0, 1), writeS=round(time.time() - t1, 1))


try:
    main()
except Exception as e:  # the reason goes to HiveMind, which tells the user
    oom = 'out of memory' in str(e).lower()
    emit(event='error', text=f'{type(e).__name__}: {e}'[:400], **({'code': 'room'} if oom else {}))
