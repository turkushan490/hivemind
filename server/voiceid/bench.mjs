// Measures voice ID (R174) inside the container: the time the check adds to a 3 s recording, and the scores between
// Kokoro voices (same voice, other sentence vs another voice). Speaks with Kokoro on the CPU; touches no database.
// Usage: docker exec hivemind node /app/server/voiceid/bench.mjs [model.onnx] [voiceIdDsp.ts] [worker.py]
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const model = process.argv[2] ?? '/data/voiceid/voxceleb_resnet34_LM.onnx';
const dsp = [process.argv[3], join(here, 'voiceIdDsp.ts'), resolve(here, '../src/services/voiceIdDsp.ts')].find((p) => p && existsSync(p));
const workerPy = process.argv[4] ?? resolve(here, 'worker.py');
const { readWav, resampleTo16k, modelInput, fbank, meanPrint, dot } = await import(pathToFileURL(dsp).href);
const python = '/opt/unsloth-venv/bin/python';
const env = { ...process.env, PYTHONPATH: '/opt/kokoro-lib', OMP_NUM_THREADS: '2', CUDA_VISIBLE_DEVICES: '' };

const VOICES = ['am_michael', 'am_adam', 'bm_george', 'af_heart', 'bf_emma'];
const LINES = ["What's the weather going to be like this afternoon?", 'Turn on the lights in the living room, please.', 'Set a timer for ten minutes and remind me to stretch.', 'Tell me a short story about a robot and a dragon.', 'Search the web for the best pizza in the neighbourhood.', 'Turn on the desk lamp and play some quiet music, please.'];
const dir = mkdtempSync(join(tmpdir(), 'voiceid-'));
try {
  execFileSync(python, ['-c', `
import sys, json, wave, numpy as np
from kokoro_onnx import Kokoro
k = Kokoro('/data/kokoro/kokoro-v1.0.onnx', '/data/kokoro/voices-v1.0.bin')
voices, lines, out = json.loads(sys.argv[1]), json.loads(sys.argv[2]), sys.argv[3]
for v in voices:
    for i, t in enumerate(lines):
        x, sr = k.create(t, voice=v, speed=1.0, lang='en-us')
        w = wave.open(f'{out}/{v}-{i}.wav', 'wb'); w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
        w.writeframes((np.clip(x, -1, 1) * 32767).astype('<i2').tobytes()); w.close()
`, JSON.stringify(VOICES), JSON.stringify(LINES), dir], { env, stdio: ['ignore', 'ignore', 'inherit'] });

  const w = spawn(python, [workerPy, '--role', 'embed', '--model', model, '--threads', '2'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = [];
  createInterface({ input: w.stdout }).on('line', (l) => waiting.shift()?.(JSON.parse(l)));
  const next = () => new Promise((r) => waiting.push(r));
  const ready = await next();
  if (!ready.ready) throw new Error(ready.error);
  const samples = (v, i) => {
    const x = readWav(readFileSync(join(dir, `${v}-${i}.wav`)));
    return resampleTo16k(x.samples, x.rate);
  };
  const embed = async (s) => {
    const t0 = performance.now();
    const x = modelInput(s);
    const dsp = performance.now() - t0;
    const p = next();
    w.stdin.write(`${JSON.stringify({ id: 1, op: 'embed', frames: x.frames, feats: Buffer.from(x.feats.buffer, x.feats.byteOffset, x.feats.byteLength).toString('base64') })}\n`);
    const r = await p;
    if (!r.emb) throw new Error(r.error);
    return { emb: r.emb, dsp, total: performance.now() - t0, speech: x.speechSeconds };
  };

  const prints = {};
  const tests = {};
  let speech = 0;
  for (const v of VOICES) {
    const e = [];
    for (let i = 0; i < 5; i++) e.push(await embed(samples(v, i)));
    speech = Math.max(speech, e.reduce((a, b) => a + b.speech, 0));
    prints[v] = meanPrint(e.map((x) => x.emb));
    tests[v] = (await embed(samples(v, 5))).emb;
  }
  console.log(`speech in the five learning sentences (slowest voice): ${speech.toFixed(1)} s`);
  console.log('score of a new sentence (row) against each learned voice (column)');
  console.log(['', ...VOICES].map((x) => x.padStart(11)).join(''));
  for (const v of VOICES) console.log([v, ...VOICES.map((p) => dot(tests[v], prints[p]).toFixed(3))].map((x) => x.padStart(11)).join(''));

  // 3 s: sentences of one voice after each other, cut at 3 s.
  const long = new Float32Array(48000);
  let at = 0;
  for (let i = 0; at < long.length; i++) {
    const s = samples('am_michael', i % 6);
    long.set(s.subarray(0, Math.min(s.length, long.length - at)), at);
    at += s.length;
  }
  const runs = [];
  for (let i = 0; i < 30; i++) runs.push(await embed(long));
  const med = (f) => runs.map(f).sort((a, b) => a - b)[Math.floor(runs.length / 2)].toFixed(0);
  console.log(`3 s recording: ${med((r) => r.total)} ms for the whole check (of which the filterbank ${med((r) => r.dsp)} ms), slowest ${Math.max(...runs.map((r) => r.total)).toFixed(0)} ms`);

  // The filterbank against torchaudio's Kaldi one, when it is there.
  try {
    const mine = fbank(long);
    const ref = JSON.parse(execFileSync(python, ['-c', `
import sys, json, numpy as np, torch, torchaudio
x = torch.from_numpy(np.frombuffer(sys.stdin.buffer.read(), dtype='<f4').copy())[None] * 32768
f = torchaudio.compliance.kaldi.fbank(x, num_mel_bins=80, frame_length=25, frame_shift=10, sample_frequency=16000, window_type='hamming', dither=0.0, use_energy=False)
print(json.dumps([list(f.shape), f.flatten().tolist()]))
`], { env: { ...env, PYTHONPATH: '' }, input: Buffer.from(long.buffer), maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'ignore'] }).toString());
    let worst = 0;
    ref[1].forEach((x, i) => (worst = Math.max(worst, Math.abs(x - mine.feats[i]))));
    console.log(`filterbank against torchaudio: ${ref[0].join('×')} values, mine ${mine.frames}×80, largest difference ${worst.toFixed(4)}`);
  } catch {
    console.log('filterbank against torchaudio: torchaudio is not here, skipped');
  }
  w.kill();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
