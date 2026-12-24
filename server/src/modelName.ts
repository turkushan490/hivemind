/** "llama3" and "llama3:latest" are the same model; "ollama.com/" prefixes are dropped. */
export const sameModel = (a: string, b: string) => {
  const norm = (m: string) => {
    const n = m.trim().replace(/^(?:https?:\/\/)?(?:www\.)?(?:ollama\.com|registry\.ollama\.ai)\//i, '').toLowerCase();
    return n.includes(':') ? n : `${n}:latest`;
  };
  return norm(a) === norm(b);
};
