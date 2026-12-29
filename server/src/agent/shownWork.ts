// R302: an answer that SHOWS a workflow as text (YAML or JSON with steps or blocks) while nothing was made. Only the shape
// of what the model wrote counts, never the user's words. A pipeline file of another tool (GitHub Actions, compose) is a
// real text, not a HiveMind workflow.
const LIST_KEY = /^[ \t]*["']?(?:workflow|steps|nodes|blocks|stages)["']?[ \t]*:[ \t]*(?:\[[ \t]*)?$/im;
const INLINE = /["'](?:nodes|steps|blocks)["']\s*:\s*\[\s*\{/i;
const OTHER_TOOL = /^[ \t]*-?[ \t]*(?:runs-on|uses|services|apiVersion|pool|image)[ \t]*:/im;

export function workflowAsText(text: string): boolean {
  if (OTHER_TOOL.test(text)) return false;
  if (INLINE.test(text)) return true;
  const at = LIST_KEY.exec(text);
  if (!at) return false;
  // Two or more "key: value" or list lines under it.
  const under = text.slice(at.index + at[0].length).split('\n').slice(1, 12);
  return under.filter((l) => /^[ \t]*(?:-[ \t]+\S|["']?[\w -]{1,40}["']?[ \t]*:)/.test(l)).length >= 2;
}
