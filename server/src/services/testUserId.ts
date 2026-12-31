// R313: who the test user of "Test HiveMind" is and what it may never do. No imports: the access check, the providers,
// the skills and the runs all look here. Everything it may use is a list of what is allowed, so a new tool, block or
// provider is closed for it until somebody adds it here.

/** Its id. A space is not allowed in a normal username, so no person can have its name. */
export const TEST_USER = 'hivetest-user';
export const TEST_USER_NAME = 'HiveMind test user';
export const isTestUser = (id: string | undefined | null) => id === TEST_USER;

/** A model that a local Ollama passes on to its cloud ("gpt-oss:120b-cloud", "glm-5:cloud"). */
export const isCloudName = (model: string) => /[:-]cloud$/i.test(model.trim());

/** The chat tools it may use: nothing that sends, logs in, installs, deletes, plans for later or reads a vault. */
const TOOLS = new Set([
  'find_tool', 'ask_user', 'todo', 'check_jobs', 'look_back',
  'search_web', 'fetch_page', 'open_pages', 'page_screenshot', 'wikipedia', 'calculate', 'date_math', 'convert_units', 'world_time', 'distance', 'public_holidays', 'weather', 'convert_currency',
  'make_chat_file', 'change_chat_file', 'read_chat_file', 'table_math', 'draw_chart', 'draw_diagram', 'make_presentation', 'compare_texts',
  'look_at', 'make_pictures', 'list_pictures', 'check_picture', 'find_references', 'list_image_models', 'lora_info',
  'make_3d_model', 'check_3d_model', 'open_3d_file', 'draft_3d_program', 'make_3d_from_picture',
  'list_projects', 'create_project', 'list_files', 'read_file', 'read_lines', 'search_files', 'find_files', 'write_file', 'append_file', 'replace_in_file', 'write_code', 'test_site', 'copy_chat_file', 'copy_chat_picture', 'file_link', 'code_outline', 'library_docs',
  'list_workflows', 'run_workflow', 'workflow_status', 'control_workflow', 'make_workflow',
  'list_skills', 'read_skill', 'list_models', 'best_model_for', 'model_details', 'pick_model',
]);
export const testToolAllowed = (name: string) => TOOLS.has(name);

/** The workflow blocks it may run: only those that think, look up and sort. */
const BLOCKS = new Set(['input', 'llm', 'review', 'judge', 'output', 'router', 'debate', 'vote', 'template', 'search', 'panel', 'foreach', 'collect', 'condition']);
export function checkTestGraph(graph: { nodes: { type: string }[] }): void {
  const bad = graph.nodes.find((n) => !BLOCKS.has(n.type));
  if (bad) throw Object.assign(new Error(`The test user may not run a "${bad.type}" block`), { statusCode: 403 });
}
