// R305: where a model ("provider/model") is chosen, shown before it is deleted.
import { db } from '../db/index.js';

/** Settings that only write a model down (scores, sizes, what ran): being in there is not "used". */
const NOT_USE = /^(models?\.|agent\.eval|bench\.|chat\.noToolsModels$|engine\.ollama$)/;

export function modelPlaces(id: string): string[] {
  const cut = id.indexOf('/');
  const whole = JSON.stringify(id);
  const provider = JSON.stringify(id.slice(0, cut));
  const model = JSON.stringify(id.slice(cut + 1));
  // Written as one id, or as a provider and a model apart.
  const has = (text: string) => text.includes(whole) || (text.includes(provider) && text.includes(model));
  const read = (sql: string) => (db.prepare(sql).all() as { name: string; text: string }[]).filter((r) => r.text === id || has(r.text));
  return [
    ...new Set([
      ...read('SELECT name, graph AS text FROM canvases').map((r) => `workflow “${r.name}”`),
      ...read('SELECT u.username AS name, s.settings AS text FROM chat_model_settings s JOIN users u ON u.id = s.owner_id').map((r) => `chat models of ${r.name}`),
      ...read('SELECT name, settings AS text FROM robots WHERE settings IS NOT NULL').map((r) => `robot ${r.name}`),
      ...read('SELECT key AS name, value AS text FROM settings')
        .filter((r) => !NOT_USE.test(r.name))
        .map((r) => `setting “${r.name.replace(/^user:[^:]*:/, '')}”`),
    ]),
  ];
}
