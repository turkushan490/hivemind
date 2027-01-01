// R294: the Tools page: every tool of the chat in plain words, and which ones the user switched off. A tool that is off is
// not offered, not in the tool box and not callable (deps.allowTool), in the Chat page and in HiveBot's chats.
import type { Chat } from '@hivemind/shared';
import type { User } from '../api/auth.js';
import { getSetting, setSetting } from '../db/index.js';
import type { AgentTool, ChatAgentDeps } from './chatAgent.js';
import { chatTools } from './chatTools.js';
import { testUserDeps } from '../services/testUser.js';
import { isTestUser } from '../services/testUserId.js';

/** Group → [name, what it does, what it needs]. A tool that is not in here still shows, with its own description. */
const GROUPS: Record<string, [name: string, about: string, needs?: string][]> = {
  'Web and facts': [
    ['search_web', 'Searches the web.'],
    ['fetch_page', 'Reads a web page.'],
    ['open_pages', 'Opens pages in a real browser and reads them, several at once.'],
    ['use_page', 'Clicks, types and scrolls in an open page.'],
    ['page_screenshot', 'Takes a picture of a page and looks at it.'],
    ['calculate', 'Counts exactly, so numbers are right.'],
    ['weather', 'The weather now and the coming days.'],
    ['convert_currency', 'Changes money at the rate of the day.'],
    ['convert_units', 'Changes cm, kg, °C, GB and other units.'],
    ['date_math', 'Counts days between dates, weekdays and week numbers.'],
    ['world_time', 'The time in other places.'],
    ['distance', 'The straight distance between two places.'],
    ['public_holidays', 'The public holidays of a country.'],
    ['wikipedia', 'Reads an article of Wikipedia.'],
    ['read_feed', 'The newest items of a news or blog feed.'],
  ],
  'Planning and messages': [
    ['remind_me', 'Reminds you at a time you say, once or again and again.'],
    ['schedule_task', 'Does a task by itself later, or every day or week.'],
    ['notify_me', 'Puts a message on your screen in HiveMind.'],
    ['wake_up_later', 'Lets a chat go on by itself after some minutes.'],
    ['wait_for', 'Goes on by itself when a page, file or workflow run changes.'],
    ['start_helper', 'Lets a second AI look things up next to the chat.'],
    ['message_helper', 'Tells a helper something extra.'],
    ['list_helpers', 'Shows how the helpers are doing.'],
    ['stop_helper', 'Stops a helper.'],
  ],
  'Files and pictures': [
    ['make_chat_file', 'Makes a file for you: text, Word, Excel, PDF.'],
    ['change_chat_file', 'Changes a file it made.'],
    ['read_chat_file', 'Reads a file you sent.'],
    ['table_math', 'Counts and filters in a table file.'],
    ['look_at', 'Looks at a picture and answers a question about it.', 'a model that can see'],
    ['make_pictures', 'Makes pictures.', 'ComfyUI'],
    ['list_pictures', 'Lists the pictures of the chat.'],
    ['check_picture', 'Checks if a picture is what you asked.', 'a model that can see'],
    ['find_references', 'Finds example pictures on the web.'],
    ['list_image_models', 'Lists the picture models and LoRAs.', 'ComfyUI'],
    ['lora_info', 'Tells what a LoRA is for.', 'ComfyUI'],
    ['find_lora', 'Searches a LoRA on Civitai and Hugging Face.'],
    ['install_lora', 'Installs a LoRA you agreed to.', 'ComfyUI; some need a Civitai key'],
    ['compare_texts', 'Shows what differs between two texts or files.'],
    ['compare_pictures', 'Says what differs between two pictures.', 'a model that can see'],
    ['read_picture_text', 'Copies the text out of a photo or screenshot.', 'a model that can see'],
    ['draw_chart', 'Draws a bar, line or pie chart from numbers.'],
    ['draw_diagram', 'Draws a flowchart or a schedule.'],
    ['edit_picture', 'Takes the background away, makes a picture bigger, puts text on it.'],
    ['make_presentation', 'Makes a PowerPoint file.'],
    ['fill_form', 'Fills in a PDF or Word form.'],
    ['show_page', 'Shows a small working page in the chat, like a calculator or a quiz.'],
    ['zip_files', 'Packs files into a zip.'],
    ['unzip_file', 'Looks in a zip and takes files out.'],
    ['download_model', 'Downloads a model file for ComfyUI, after your yes.'],
  ],
  'Sound and video': [
    ['media_info', 'Length, size and kind of a video or sound file.'],
    ['change_media', 'Cuts, resizes, turns and converts video and sound.'],
    ['join_media', 'Puts clips, photos or sounds together, with music and subtitles.'],
    ['make_music', 'Makes music from a description.', 'ComfyUI with a music model'],
    ['make_voice_file', 'Makes a sound file of a text.', 'a voice'],
    ['transcribe', 'Writes out what is said in a recording.', 'speech to text'],
    ['watch_video', 'Looks at what happens in a video.', 'a model that can see'],
    ['read_aloud', 'Reads an answer aloud.', 'a voice'],
  ],
  '3D models': [
    ['make_3d_model', 'Makes a 3D model.'],
    ['check_3d_model', 'Looks at a 3D model for faults.', 'a model that can see'],
    ['open_3d_file', 'Opens a 3D file you send.'],
    ['draft_3d_program', 'Makes a first shape from a picture, to build on.', 'Code-Any-Shape (Settings)'],
    ['make_3d_from_picture', 'Makes a 3D model from a photo.', 'ComfyUI'],
  ],
  'Projects and code': [
    ['list_projects', 'Lists your projects.'],
    ['create_project', 'Makes a new project.'],
    ['list_files', 'Lists the files of a project.'],
    ['read_file', 'Reads a file of a project.'],
    ['read_lines', 'Reads a part of a long file.'],
    ['search_files', 'Searches text in a project.'],
    ['find_files', 'Finds files by name.'],
    ['write_file', 'Writes a file in a project.'],
    ['append_file', 'Adds to the end of a file.'],
    ['replace_in_file', 'Changes a piece of a file.'],
    ['write_code', 'Lets the coding model write a file.'],
    ['test_site', 'Opens a site it made and looks for faults.'],
    ['copy_files', 'Copies files between projects.'],
    ['copy_chat_file', 'Puts a file of the chat in a project.'],
    ['copy_chat_picture', 'Puts a picture of the chat in a project.'],
    ['file_link', 'Gives the link of a file.'],
    ['code_outline', 'Functions and classes of a project, and where they are used.'],
    ['github_read', 'Reads a public GitHub repository.'],
    ['library_docs', 'The manual and newest version of a package.'],
  ],
  'Memory and chats': [
    ['new_chat', 'Moves a task to its own new chat.'],
    ['manage_chats', 'Finds, renames and archives your chats, asks first.'],
    ['memory_save', 'Remembers something about you.'],
    ['memory_read', 'Reads what it remembered.'],
    ['memory_forget', 'Forgets something.'],
    ['archive_search', 'Searches your archived chats.'],
    ['archive_read', 'Reads an archived chat.'],
    ['look_back', 'Finds what was said earlier in a long chat.'],
    ['search_hivebot_chats', 'Searches chats with HiveBot.'],
    ['read_hivebot_chat', 'Reads a chat with HiveBot.'],
    ['search_my_chats', 'Lets HiveBot search your chats.'],
    ['read_my_chat', 'Lets HiveBot read one of your chats.'],
  ],
  'Workflows, skills and models': [
    ['list_workflows', 'Lists your workflows.'],
    ['run_workflow', 'Runs a workflow.'],
    ['workflow_status', 'Tells how a run is doing.'],
    ['control_workflow', 'Pauses, resumes or stops a run.'],
    ['make_workflow', 'Makes a workflow for a job.'],
    ['change_workflow', 'Changes a workflow, asks first.'],
    ['list_skills', 'Lists the skills.'],
    ['read_skill', 'Reads a skill and follows it.'],
    ['run_skill', 'Runs the programs a skill brings, after your yes.'],
    ['find_skill', 'Finds the skill that fits what you need.'],
    ['try_skill', 'Tries a skill it wrote.'],
    ['create_skill', 'Writes a new skill.'],
    ['update_skill', 'Changes a skill.'],
    ['save_skill', 'Saves a skill you agreed to.'],
    ['list_models', 'Lists the AI models.'],
    ['best_model_for', 'Says which model is best for a kind of work, by the Model test.'],
    ['model_details', 'Everything known about one model.'],
    ['pick_model', 'Goes on with another model.'],
    ['set_memory', 'Sets how much a model can hold.'],
    ['check_jobs', 'Looks how work in the background goes.'],
  ],
  'Home, servers and vault': [
    ['home', 'Lights, sensors and more at home.', 'Home Assistant'],
    ['vault_list', 'Lists the names in your vault, never a secret.'],
    ['ask_secret', 'Asks you for a login in a safe box.'],
    ['ssh_run', 'Runs a command on a server you allow.', 'an SSH key in the vault'],
  ],
};
/** Without these the chat does not work: no switch. */
const FIXED: [string, string][] = [
  ['find_tool', 'Takes a tool out of the tool box.'],
  ['ask_user', 'Asks you a question with buttons.'],
  ['todo', 'Keeps its list of steps.'],
];
const isFixed = (name: string) => FIXED.some(([n]) => n === name);

const key = (ownerId: string) => `tools.off:${ownerId}`;
export function offTools(ownerId: string): Set<string> {
  try {
    const v = JSON.parse(getSetting(key(ownerId)) ?? '[]') as unknown;
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !isFixed(x)) : []);
  } catch {
    return new Set();
  }
}
const save = (ownerId: string, off: Set<string>) => setSetting(key(ownerId), JSON.stringify([...off].sort()));

export interface ToolRow {
  name: string;
  about: string;
  group: string;
  needs?: string;
  on: boolean;
  /** Always on. */
  fixed?: boolean;
}

/** Every tool a chat of this user can get. */
export function toolList(user: User): ToolRow[] {
  const off = offTools(user.id);
  const rows: ToolRow[] = Object.entries(GROUPS).flatMap(([group, list]) => list.map(([name, about, needs]) => ({ name, about, group, ...(needs && { needs }), on: !off.has(name) })));
  const known = new Set([...rows.map((r) => r.name), ...FIXED.map(([n]) => n)]);
  // Tools that came later and are not described above.
  for (const t of everyTool(user)) {
    const name = t.def.function.name;
    if (known.has(name)) continue;
    known.add(name);
    const about = (t.brief ?? (t.def.function.description ?? '').split(/(?<=\.)\s/)[0]).trim();
    rows.push({ name, about: about.charAt(0).toUpperCase() + about.slice(1), group: 'More', on: !off.has(name) });
  }
  return [...rows, ...FIXED.map(([name, about]) => ({ name, about, group: 'Always on', on: true, fixed: true }))];
}

/** The tools of an ordinary chat with everything there is (nothing is run). */
export function everyTool(user: User): AgentTool[] {
  const none = async () => {
    throw new Error('Only a list');
  };
  const chat = { id: '-', title: '', lock: 'locked', attachments: [], artifacts: [] } as unknown as Chat;
  return chatTools({ user, chat, model: '', chatPictures: [], searchWeb: none, installLora: none, loraSearch: { find: none, fromLink: none }, designWorkflow: none, lookAt: none, reviewShots: none, writeCode: { model: () => undefined, write: none } });
}

export function setTool(user: User, name: string, on: boolean): boolean {
  if (isFixed(name) || !toolList(user).some((t) => t.name === name)) return false;
  const off = offTools(user.id);
  if (on) off.delete(name);
  else off.add(name);
  save(user.id, off);
  return true;
}
export const allToolsOn = (ownerId: string) => save(ownerId, new Set());

/** The agent's deps without what this user switched off: neither the tools nor the paths that need no tool call. */
export function withSwitches(deps: ChatAgentDeps, ownerId: string): ChatAgentDeps {
  if (isTestUser(ownerId)) return testUserDeps(deps);
  const off = offTools(ownerId);
  if (!off.size) return deps;
  return {
    ...deps,
    ...(deps.tools && { tools: (x) => deps.tools!(x).filter((t) => !off.has(t.def.function.name)) }),
    allowTool: (name) => !off.has(name) && (deps.allowTool?.(name) ?? true),
    ...(off.has('make_pictures') && { makeImages: undefined }),
    ...(off.has('make_3d_from_picture') && { mesh3d: undefined }),
    ...(off.has('make_workflow') && { designWorkflow: undefined }),
  };
}
