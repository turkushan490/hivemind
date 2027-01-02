import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { config } from '../config.js';

// Each entry runs once, in order; never edit an old one, add a new one.
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    pw_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE api_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_used_at TEXT
  );
  CREATE TABLE providers (
    id TEXT PRIMARY KEY,
    preset TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    api_key_enc TEXT,
    owner_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 1,
    local INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE canvases (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT,
    graph TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    canvas_id TEXT,
    question TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at TEXT,
    final TEXT,
    cost REAL,
    events TEXT
  );
  CREATE INDEX runs_owner ON runs(owner_id, started_at);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
  `
  CREATE TABLE error_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    source TEXT NOT NULL,
    message TEXT NOT NULL,
    detail TEXT,
    user_id TEXT,
    run_id TEXT,
    seen INTEGER NOT NULL DEFAULT 0
  );
  `,
  `
  CREATE TABLE model_stats (
    provider_id TEXT NOT NULL,
    model TEXT NOT NULL,
    load_ms REAL,
    tokens_per_sec REAL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (provider_id, model)
  );
  `,
  `
  CREATE TABLE memory (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX memory_key ON memory(owner_id, key, id);
  `,
  `
  ALTER TABLE providers ADD COLUMN parallel INTEGER NOT NULL DEFAULT 0;
  `,
  `
  ALTER TABLE canvases ADD COLUMN shared INTEGER NOT NULL DEFAULT 0;
  `,
  `
  CREATE TABLE run_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    node_id TEXT NOT NULL,
    node_type TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cost REAL,
    gen_ms REAL,
    at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX run_usage_owner ON run_usage(owner_id, at);
  CREATE INDEX run_usage_run ON run_usage(run_id);
  CREATE TABLE run_winners (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    node_id TEXT NOT NULL,
    node_type TEXT NOT NULL,
    winner_node TEXT NOT NULL,
    winner_label TEXT NOT NULL,
    winner_model TEXT,
    contenders TEXT NOT NULL,
    at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX run_winners_owner ON run_winners(owner_id, at);
  `,
  `
  ALTER TABLE runs ADD COLUMN vars TEXT;
  `,
  `
  ALTER TABLE memory ADD COLUMN tags TEXT;
  CREATE TABLE memory_keys (
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner_id, key)
  );
  `,
  `
  ALTER TABLE api_tokens ADD COLUMN scope TEXT;
  `,
  `
  CREATE TABLE lab_runs (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    config TEXT NOT NULL,
    status TEXT NOT NULL,
    error TEXT,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    stopped_at TEXT
  );
  CREATE TABLE lab_turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES lab_runs(id) ON DELETE CASCADE,
    game INTEGER NOT NULL,
    turn INTEGER NOT NULL,
    seed INTEGER NOT NULL,
    model TEXT NOT NULL,
    prompt_version TEXT NOT NULL DEFAULT 'v1',
    input TEXT NOT NULL,
    output TEXT NOT NULL,
    json_valid INTEGER NOT NULL,
    verdict TEXT,
    jev_verdict TEXT,
    error_types TEXT NOT NULL DEFAULT '[]',
    story_score REAL,
    jev_story REAL,
    tokens_per_s REAL,
    ms REAL,
    corrected TEXT,
    review TEXT,
    at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX lab_turns_run ON lab_turns(run_id, id);
  CREATE INDEX lab_turns_review ON lab_turns(review);
  `,
  `
  CREATE TABLE lab_trains (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    base TEXT NOT NULL,
    name TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    settings TEXT NOT NULL,
    rows INTEGER NOT NULL,
    state TEXT NOT NULL,
    progress TEXT,
    error TEXT,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at TEXT
  );
  `,
  `
  CREATE TABLE datasets (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'text',
    description TEXT,
    system TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (owner_id, name)
  );
  CREATE TABLE dataset_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dataset_id TEXT NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
    input TEXT NOT NULL DEFAULT '',
    output TEXT NOT NULL DEFAULT '',
    system TEXT,
    files TEXT,
    source TEXT NOT NULL,
    ref TEXT,
    review TEXT,
    meta TEXT,
    at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX dataset_items_ds ON dataset_items(dataset_id, id);
  CREATE UNIQUE INDEX dataset_items_ref ON dataset_items(dataset_id, ref) WHERE ref IS NOT NULL;
  ALTER TABLE lab_trains ADD COLUMN dataset_id TEXT;
  ALTER TABLE lab_trains ADD COLUMN kind TEXT NOT NULL DEFAULT 'text';
  ALTER TABLE lab_trains ADD COLUMN backend TEXT NOT NULL DEFAULT 'local';
  `,
  `
  CREATE TABLE workflow_schedules (
    canvas_id TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    time TEXT NOT NULL,
    days TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_run_at TEXT,
    PRIMARY KEY (canvas_id, owner_id)
  );
  ALTER TABLE lab_trains ADD COLUMN token_id TEXT;
  `,
  `
  -- Hugging Face imports: [{repo, license, url, position}] per dataset; position is where the next import of that repo starts.
  ALTER TABLE datasets ADD COLUMN sources TEXT;
  `,
  `
  -- Who or what started a run: "Screen", "API: <token name>", "/v1: <token name>", "Schedule", "Batch".
  ALTER TABLE runs ADD COLUMN source TEXT;
  `,
  `
  -- Access profiles (Settings → Access): which providers, models and LoRAs a user or API token may use.
  -- providers: {"<providerId>": {"models": "all" | [names or globs], "loras": "none" | "all" | [names or globs]}}.
  -- "everything" is built in (not stored); Basic starts with every shared cloud provider, all models, no LoRAs.
  CREATE TABLE access_profiles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    providers TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  INSERT INTO access_profiles (id, name, providers) VALUES ('basic', 'Basic', COALESCE((
    SELECT json_group_object(id, json('{"models":"all","loras":"none"}')) FROM providers
    WHERE owner_id IS NULL AND local = 0 AND kind NOT IN ('decision', 'comfyui', 'ollama')
  ), '{}'));
  ALTER TABLE users ADD COLUMN profile_id TEXT;
  ALTER TABLE api_tokens ADD COLUMN profile_id TEXT;
  UPDATE users SET profile_id = 'basic' WHERE role != 'admin';
  UPDATE api_tokens SET profile_id = 'everything' WHERE user_id IN (SELECT id FROM users WHERE role = 'admin');
  -- Who owns each file in the files folder. A path without a row is admin-only.
  CREATE TABLE files (
    path TEXT PRIMARY KEY,
    owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX files_owner ON files(owner_id);
  `,
  `
  -- Projects: a folder of files that stays between runs (files/projects/<id>/), e.g. a website.
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    folder TEXT NOT NULL,
    github_repo TEXT,
    github_branch TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX projects_owner ON projects(owner_id);
  -- What each run (or edit) changed in a project: [{path, status, added, removed, diff}].
  CREATE TABLE project_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    run_id TEXT,
    source TEXT NOT NULL,
    changes TEXT NOT NULL,
    at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX project_changes_project ON project_changes(project_id, id);
  -- Settings → GitHub, per user: the token (encrypted) and the commit author.
  CREATE TABLE github_accounts (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    token_enc TEXT NOT NULL,
    last4 TEXT NOT NULL,
    login TEXT,
    author_name TEXT,
    author_email TEXT
  );
  -- Skills: a folder with SKILL.md (data/skills/<id>/); shared ones every user may use.
  CREATE TABLE skills (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    shared INTEGER NOT NULL DEFAULT 0,
    folder TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (owner_id, name)
  );
  `,
  `
  -- A running run's progress (how it was started, what its blocks did, its events), so it can go on after a restart.
  ALTER TABLE runs ADD COLUMN checkpoint TEXT;
  `,
  `
  -- A canvas an app installed and keeps up to date ("hivebot"); null once someone edits it by hand.
  ALTER TABLE canvases ADD COLUMN managed_by TEXT;
  `,
  `
  ALTER TABLE providers ADD COLUMN cpu_only INTEGER NOT NULL DEFAULT 0;
  `,
  `
  ALTER TABLE canvases ADD COLUMN folder TEXT;
  `,
  `
  -- A project that is a folder of another app (T3 Code's /projects/x), opened in place instead of files/projects/<id>.
  ALTER TABLE projects ADD COLUMN external TEXT;
  `,
  `
  -- HiveBot robots: each with its own token (api_tokens, scope.robot = its id), what it last reported, and its config.
  CREATE TABLE robots (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_id TEXT,
    board TEXT,
    room TEXT,
    home_ssids TEXT NOT NULL DEFAULT '[]',
    wifi_enc TEXT,
    last_seen TEXT,
    battery REAL,
    firmware TEXT,
    ip TEXT,
    ssid TEXT,
    rssi REAL,
    last_event TEXT,
    config_version INTEGER NOT NULL DEFAULT 1,
    firmware_target TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  `,
  `
  -- Per-robot settings (what the owner set, and what the robot says it uses now) and a PIN change on its way.
  ALTER TABLE robots ADD COLUMN settings TEXT;
  ALTER TABLE robots ADD COLUMN reported TEXT;
  ALTER TABLE robots ADD COLUMN pin_change TEXT;
  -- Background jobs ("that needs more time"): a run started from /v1 that the robot (or app) asks about later.
  CREATE TABLE robot_jobs (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    robot_id TEXT,
    canvas_id TEXT,
    character TEXT,
    title TEXT,
    seen INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX robot_jobs_owner ON robot_jobs(owner_id, created_at);
  `,
  `
  -- GPU priority per run (1 = runs first … 200, default 100): which waiting run takes a shared GPU next.
  ALTER TABLE runs ADD COLUMN priority INTEGER;
  `,
  `
  -- A firmware reinstall on its way to a robot (H8): {version, id} to put a version on again (same or older) over Wi-Fi.
  ALTER TABLE robots ADD COLUMN reinstall TEXT;
  `,
  `
  -- H20: a HiveBot workspace workflow is deleted by itself after this many days without a run (default 7).
  ALTER TABLE canvases ADD COLUMN ttl_days INTEGER;
  `,
  `
  -- Unlock mode: a hidden workflow only shows for its owner while unlock mode is on.
  ALTER TABLE canvases ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- H37: a job started by another job (an agent's workflows) knows its parent; jobs tell the owner things at once.
  ALTER TABLE robot_jobs ADD COLUMN parent_id TEXT;
  CREATE INDEX robot_jobs_parent ON robot_jobs(parent_id);
  CREATE TABLE job_notices (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    job_id TEXT,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    character TEXT,
    text TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'say',
    urgent INTEGER NOT NULL DEFAULT 0,
    seen INTEGER NOT NULL DEFAULT 0,
    answer TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX job_notices_owner ON job_notices(owner_id, seen, created_at);
  `,
  // Invite links (rollout R1): the admin makes a one-time link; whoever opens it makes their own account.
  `
  CREATE TABLE invites (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    profile_id TEXT,
    note TEXT,
    created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at INTEGER NOT NULL,
    used_at TEXT,
    used_by TEXT
  );
  `,
  // Per-profile limits (rollout R1): a GPU place in the queue (guests behind the owner) and runs per day.
  `
  ALTER TABLE access_profiles ADD COLUMN priority INTEGER;
  ALTER TABLE access_profiles ADD COLUMN daily_runs INTEGER;
  `,
  `
  -- HiveBot conversations survive a restart (and keep context across character switches): one row per session.
  CREATE TABLE hivebot_sessions (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    kind TEXT NOT NULL,
    who TEXT NOT NULL,
    character TEXT,
    last_answer_at INTEGER NOT NULL DEFAULT 0,
    follow_ups INTEGER NOT NULL DEFAULT 0,
    history TEXT NOT NULL DEFAULT '[]',
    locked INTEGER NOT NULL DEFAULT 0,
    last_used INTEGER NOT NULL DEFAULT 0,
    last_question TEXT,
    PRIMARY KEY (owner_id, id)
  );
  `,
  `
  -- Settings → Chat: which model the chat agent picks per difficulty level, for locked and unlocked chats.
  -- One JSON row per owner (ChatModelSettings in @hivemind/shared chat.ts); missing = sane defaults.
  CREATE TABLE chat_model_settings (
    owner_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    settings TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  `,
  `
  -- HiveMind Chat (own chat, not HiveBot): chats per owner, kept until deleted for good; deleted_at = in the trash.
  CREATE TABLE chats (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT 'New chat',
    title_set INTEGER NOT NULL DEFAULT 0,
    lock TEXT NOT NULL DEFAULT 'locked',
    preset TEXT NOT NULL DEFAULT 'chat',
    pinned INTEGER NOT NULL DEFAULT 0,
    attachments TEXT NOT NULL DEFAULT '[]',
    artifacts TEXT NOT NULL DEFAULT '[]',
    deleted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX chats_owner ON chats(owner_id, deleted_at, updated_at);
  CREATE TABLE chat_messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    images TEXT,
    meta TEXT,
    events TEXT,
    compacted INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX chat_messages_chat ON chat_messages(chat_id, seq);
  `,
  `
  -- Projects page folders (per user) and which folder each user put a project in. Deleting a folder puts its
  -- projects back under "No folder"; an admin's folders never change how the owner sorts their own list.
  CREATE TABLE project_folders (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (owner_id, name COLLATE NOCASE)
  );
  CREATE TABLE project_placements (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    folder_id TEXT NOT NULL REFERENCES project_folders(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, project_id)
  );
  CREATE INDEX project_placements_folder ON project_placements(folder_id);
  `,
  `
  -- Shared chat links: a long random token opens one (locked) chat for people without a login, read only or with
  -- prompting. Turned off (active = 0) or deleted, the link stops working at once; deleting the chat deletes its links.
  CREATE TABLE chat_shares (
    id TEXT PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'read',
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_used_at TEXT
  );
  CREATE INDEX chat_shares_owner ON chat_shares(owner_id, created_at);
  CREATE INDEX chat_shares_chat ON chat_shares(chat_id);
  `,
  `
  -- A project's preview is offline (0, only for people logged in to HiveMind) or online (1, anyone with the link).
  ALTER TABLE projects ADD COLUMN online INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- R57: select many on the Projects and Problems pages. A user archives projects for themselves (hidden under
  -- "Archived" until restored); a problem can be archived (out of the list, kept in the Archived view).
  CREATE TABLE project_archived (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    archived_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, project_id)
  );
  ALTER TABLE error_log ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- R65: a project made by an unlocked chat is hidden: only its owner sees it, and only while unlock mode is on (or
  -- from an unlocked chat). Locked chats, other users, admins, the Map and shares never see it.
  ALTER TABLE projects ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- R69: memory search by meaning. One vector per piece of memory (a fact, a line of a fact file, a part of an archived
  -- or older chat) per embedding model; hash = the piece's text, so a changed piece is embedded again.
  CREATE TABLE memory_vectors (
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    model TEXT NOT NULL,
    space TEXT NOT NULL,
    hash TEXT NOT NULL,
    dim INTEGER NOT NULL,
    vec BLOB NOT NULL,
    PRIMARY KEY (owner_id, key, model)
  );
  `,
  `
  -- R74: a LoRA's Civitai page read once (trigger words, weight, description, example prompts + settings), per owner and
  -- LoRA name as ComfyUI lists it. card = JSON (agent/loraCard.ts LoraCard); at = when it was read (ms).
  CREATE TABLE lora_cards (
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    card TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (owner_id, name)
  );
  `,
  `
  -- R81: who made a project — 'user' (made by the user, or asked for in so many words) or 'chat' (a chat made it on its
  -- own; listed under "Chat-made projects") + the chat that made it. Older ones are sorted in once by their name: the
  -- per-chat folders (chats/<id>), "Chat pictures", and projects named after a chat of the same owner.
  ALTER TABLE projects ADD COLUMN origin TEXT NOT NULL DEFAULT 'user';
  ALTER TABLE projects ADD COLUMN origin_chat TEXT;
  UPDATE projects SET origin = 'chat',
    origin_chat = COALESCE(
      (SELECT c.id FROM chats c WHERE c.owner_id = projects.owner_id AND (c.id = substr(projects.name, 7) OR c.title = projects.name) ORDER BY c.created_at DESC LIMIT 1),
      NULL)
  WHERE external IS NULL AND github_repo IS NULL AND (
    name LIKE 'chats/%' OR name = 'Chat pictures'
    OR EXISTS (SELECT 1 FROM chats c WHERE c.owner_id = projects.owner_id AND c.title = projects.name AND c.title <> 'New chat'));
  `,
  `
  -- R101: a LoRA card read for a hidden chat (or of a LoRA HiveMind did not put in loras/HiveMind/) shows only unlocked.
  ALTER TABLE lora_cards ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;
  UPDATE lora_cards SET hidden = 1 WHERE NOT (replace(name, char(92), '/') LIKE 'HiveMind/%' AND replace(name, char(92), '/') NOT LIKE 'HiveMind/Hidden/%');
  `,
  `
  -- R126: how the user rated an answer, per model and kind of work (agent/modelSheets.ts). No chat text, only a reason
  -- from a fixed list. question_id = the user message: a model that failed on it is not tried on it again.
  CREATE TABLE model_ratings (
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    question_id TEXT NOT NULL,
    model TEXT NOT NULL,
    kind TEXT NOT NULL,
    vote TEXT NOT NULL,
    why TEXT,
    at INTEGER NOT NULL,
    PRIMARY KEY (owner_id, message_id)
  );
  `,
  `
  -- R127: skills made or changed in a chat, waiting for the Save button (services/skillDrafts.ts). files/before = JSON
  -- {path: text}, only the files that change.
  CREATE TABLE skill_drafts (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
    replace_id TEXT,
    hidden INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    files TEXT NOT NULL,
    before TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    skill_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_skill_drafts_chat ON skill_drafts(chat_id);
  `,
  `
  -- R174: voice ID (services/voiceId.ts). Voiceprints are biometric: print_enc / pcm_enc are encrypted (crypto.ts) and
  -- never leave the server. One print per person (name: 'owner' or a known person) and device ('robot', 'pc', ...).
  CREATE TABLE voice_prints (
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    device TEXT NOT NULL,
    role TEXT NOT NULL,
    print_enc TEXT NOT NULL,
    samples INTEGER NOT NULL,
    speech_seconds REAL NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (owner_id, name, device)
  );
  -- HiveBot's own voices ("self"), made by speaking a few sentences with each app voice; fingerprint = what it was made
  -- from (made again when the voice changes).
  CREATE TABLE voice_self_prints (
    voice TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    print_enc TEXT,
    error TEXT,
    created_at INTEGER NOT NULL
  );
  -- Learning samples until finish / cancel, 24 hours at most.
  CREATE TABLE voice_samples (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    device TEXT NOT NULL,
    speech_seconds REAL NOT NULL,
    pcm_enc TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_voice_samples_owner ON voice_samples(owner_id, name);
  -- The last checks (time, device, decision, score), no audio and no text: for setting the threshold.
  CREATE TABLE voice_checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    device TEXT NOT NULL,
    decision TEXT NOT NULL,
    name TEXT,
    score REAL,
    speech_seconds REAL,
    ms INTEGER,
    reason TEXT
  );
  CREATE INDEX idx_voice_checks_owner ON voice_checks(owner_id, at);
  `,
  `
  -- R173: every HiveBot talk (robot, Windows app, browser) is a chat the owner can read and continue, strictly apart
  -- from the own chats (services/hivebotChats.ts). Kept until deleted. Times are ms. lock = 'locked' (a guest's, or from
  -- a locked device) or 'unlocked' (the owner's): set when the chat is made, never changed. guest is only read from it.
  CREATE TABLE hivebot_chats (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    title_set INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL DEFAULT 'browser',
    device TEXT NOT NULL DEFAULT '',
    character TEXT,
    lock TEXT NOT NULL CHECK (lock IN ('locked', 'unlocked')),
    guest INTEGER GENERATED ALWAYS AS (lock = 'locked') VIRTUAL,
    pinned INTEGER NOT NULL DEFAULT 0,
    summary TEXT,
    attachments TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TRIGGER hivebot_chats_lock_fixed BEFORE UPDATE OF lock ON hivebot_chats WHEN NEW.lock <> OLD.lock
    BEGIN SELECT RAISE(ABORT, 'The lock of a HiveBot chat never changes'); END;
  CREATE INDEX idx_hivebot_chats_owner ON hivebot_chats(owner_id, updated_at);
  CREATE TABLE hivebot_chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL REFERENCES hivebot_chats(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    character TEXT,
    text TEXT NOT NULL,
    turn_id TEXT,
    message_id TEXT,
    events TEXT,
    meta TEXT,
    status TEXT NOT NULL DEFAULT 'done',
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX idx_hivebot_chat_messages_msg ON hivebot_chat_messages(chat_id, message_id) WHERE message_id IS NOT NULL;
  CREATE INDEX idx_hivebot_chat_messages_chat ON hivebot_chat_messages(chat_id, id);
  CREATE INDEX idx_hivebot_chat_messages_turn ON hivebot_chat_messages(turn_id);
  -- Which chat a device's next turn goes to; chat_id NULL = "new chat" was asked; opened = picked by hand (no time limit).
  CREATE TABLE hivebot_chat_devices (
    owner_id TEXT NOT NULL,
    device TEXT NOT NULL,
    chat_id TEXT,
    opened INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner_id, device)
  );
  -- A robot says in its heartbeat whether it is locked; pin_check = the salt and hash of its unlock PIN (never digits),
  -- so a spoken PIN is taken out of a HiveBot chat before it is stored.
  -- locked: 0 only when its last heartbeat said so (NULL = it did not say: counts as locked).
  ALTER TABLE robots ADD COLUMN locked INTEGER;
  ALTER TABLE robots ADD COLUMN pin_check TEXT;
  -- The conversations kept so far (hivebot_sessions) move in once, nothing lost: one chat per session.
  INSERT INTO hivebot_chats (id, owner_id, title, kind, device, character, lock, created_at, updated_at)
    SELECT 'hbs-' || lower(hex(owner_id)) || '-' || lower(hex(id)), owner_id,
      COALESCE(substr((SELECT json_extract(j.value, '$.content') FROM json_each(s.history) j WHERE json_extract(j.value, '$.role') = 'user' ORDER BY CAST(j.key AS INTEGER) LIMIT 1), 1, 60), ''),
      CASE WHEN kind = 'robot' THEN 'robot' ELSE 'browser' END, id, character, CASE WHEN locked THEN 'locked' ELSE 'unlocked' END,
      COALESCE(NULLIF(last_used, 0), CAST(strftime('%s', 'now') AS INTEGER) * 1000), COALESCE(NULLIF(last_used, 0), CAST(strftime('%s', 'now') AS INTEGER) * 1000)
    FROM hivebot_sessions s WHERE json_valid(history) AND json_array_length(history) > 0;
  INSERT INTO hivebot_chat_messages (chat_id, role, character, text, created_at)
    SELECT c.id, json_extract(j.value, '$.role'),
      CASE WHEN json_extract(j.value, '$.role') = 'assistant' THEN s.character END,
      json_extract(j.value, '$.content'), c.updated_at
    FROM hivebot_sessions s JOIN hivebot_chats c ON c.id = 'hbs-' || lower(hex(s.owner_id)) || '-' || lower(hex(s.id)), json_each(s.history) j
    WHERE json_extract(j.value, '$.role') IN ('user', 'assistant') AND json_type(j.value, '$.content') = 'text'
    ORDER BY c.id, CAST(j.key AS INTEGER);
  INSERT INTO hivebot_chat_devices (owner_id, device, chat_id, opened, updated_at)
    SELECT owner_id, device, id, 0, updated_at FROM hivebot_chats WHERE id LIKE 'hbs-%';
  `,
  `
  -- R179: the vault (services/vault.ts). Names, sites/hosts (JSON array), user, public key and fingerprints are plain;
  -- secret_enc = AES-256-GCM JSON bound to owner + id + kind. host_keys = JSON {host: "ssh-ed25519 AAAA…"} (pinned).
  CREATE TABLE vault_items (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    sites TEXT NOT NULL DEFAULT '[]',
    username TEXT,
    port INTEGER,
    public_key TEXT,
    fingerprint TEXT,
    host_keys TEXT,
    flags TEXT,
    origin TEXT,
    secret_enc TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_used_at TEXT,
    last_used_chat TEXT
  );
  CREATE INDEX idx_vault_items_owner ON vault_items(owner_id, kind);
  -- "This chat" / "Always for this site" answers per item (Once lives in memory only).
  CREATE TABLE vault_grants (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL REFERENCES vault_items(id) ON DELETE CASCADE,
    scope TEXT NOT NULL,
    chat_id TEXT,
    site TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_vault_grants_item ON vault_grants(item_id);
  -- Browser sessions kept with "stay logged in" (encrypted, bound to owner + origin).
  CREATE TABLE vault_sessions (
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    origin TEXT NOT NULL,
    data_enc TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (owner_id, origin)
  );
  `,
  `
  -- R181: the workflow jobs a chat started (kind 'chat' = Chat page, 'hivebot' = a HiveBot chat), so the chat follows
  -- them; hidden = started by an unlocked chat or of a hidden workflow. And the backups change_workflow keeps (undo).
  CREATE TABLE chat_jobs (
    chat_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'chat',
    hidden INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (chat_id, job_id)
  );
  CREATE INDEX idx_chat_jobs_owner ON chat_jobs(owner_id, chat_id);
  CREATE TABLE canvas_backups (
    id TEXT PRIMARY KEY,
    canvas_id TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    graph TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_canvas_backups ON canvas_backups(canvas_id, owner_id);
  `,
  `
  -- R187: messages waiting behind a running HiveBot answer (services/hivebotQueue.ts), so a restart doesn't lose them.
  -- payload = JSON {text, character, mode, messageId, along, robotId, locked, isNew}. A row goes when its turn starts.
  CREATE TABLE hivebot_chat_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL REFERENCES hivebot_chats(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_hivebot_chat_queue_chat ON hivebot_chat_queue(chat_id, id);
  `,
  `
  -- R189: a robot job that belongs to a HiveBot chat saves its result there (services/jobChat.ts). save = 0: the chat
  -- only follows it (a job the agent started), 1: its result is still to be saved, 2: saved. asked = the last question
  -- notice saved as a message.
  ALTER TABLE chat_jobs ADD COLUMN save INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE chat_jobs ADD COLUMN asked TEXT;
  CREATE INDEX idx_chat_jobs_job ON chat_jobs(job_id);
  `,
  `
  -- R191: the night run of HiveBot chats (services/hivebotNight.ts). archived_at = when the chat went to the archive
  -- (NULL = in the list; archived is never deleted). memory_upto = the last message id the night memory has read.
  ALTER TABLE hivebot_chats ADD COLUMN archived_at INTEGER;
  ALTER TABLE hivebot_chats ADD COLUMN memory_upto INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX idx_hivebot_chats_archived ON hivebot_chats(owner_id, archived_at);
  `,
  `
  -- The bin (owner's decision 2026-12-26: a chat stays until he removes it himself). deleted_at = in the bin; it stays there
  -- until restored or deleted for good, never emptied by itself. chat_bin_log = what happened to a chat and by what; never a title or text.
  ALTER TABLE hivebot_chats ADD COLUMN deleted_at INTEGER;
  CREATE TABLE chat_bin_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    hidden INTEGER NOT NULL DEFAULT 0,
    what TEXT NOT NULL,
    by_what TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX idx_chat_bin_log_owner ON chat_bin_log(owner_id, id);
  `,
  `
  -- R219: problem (red, counts for the badge) or notice (HiveMind's own normal work: orange, never in the badge).
  -- Old rows: only the exact message starts our own code writes for normal work become notices; anything that says
  -- it failed stays a problem.
  ALTER TABLE error_log ADD COLUMN level TEXT NOT NULL DEFAULT 'problem';
  UPDATE error_log SET level = 'notice' WHERE
    (message LIKE 'GPU priority: %' AND message NOT LIKE '%fail%' AND message NOT LIKE '%could not%' AND message NOT LIKE '%error%')
    OR (message LIKE 'Nightly model test: %' AND message LIKE '% tested — %')
    OR (message LIKE 'GPU watcher: moved %' AND message NOT LIKE '%fail%')
    OR message LIKE 'Speech to text was slow: %';
  `,
  `
  -- R294: what a chat planned for later (reminders, tasks, wake-ups, waits) and the messages for the owner's page.
  -- next_at / last_run_at / created_at are milliseconds; hidden = made in an unlocked chat.
  CREATE TABLE chat_plans (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    chat_id TEXT NOT NULL,
    hidden INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    next_at INTEGER,
    time TEXT,
    days TEXT NOT NULL DEFAULT '',
    every_min INTEGER,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_run_at INTEGER,
    last_result TEXT,
    data TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
  );
  CREATE INDEX idx_chat_plans_due ON chat_plans(enabled, next_at);
  CREATE TABLE chat_notices (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    chat_id TEXT NOT NULL,
    hidden INTEGER NOT NULL DEFAULT 0,
    text TEXT NOT NULL,
    seen INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_chat_notices_owner ON chat_notices(owner_id, seen, created_at);
  `,
  // R302: what a HiveBot chat's title was made from (talk, work, night; NULL = none made yet), and the robot's uptime.
  `
  ALTER TABLE hivebot_chats ADD COLUMN title_from TEXT;
  ALTER TABLE robots ADD COLUMN uptime_s INTEGER;
  `,
  // R320: what outside programs asked through /v1, as chats (services/externChats.ts), and the switch for it per API token. Times are ms.
  `
  CREATE TABLE extern_chats (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    client TEXT NOT NULL,
    session TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    UNIQUE(owner_id, client, session)
  );
  CREATE TABLE extern_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL REFERENCES extern_chats(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    tools TEXT,
    model TEXT,
    tokens INTEGER,
    tokens_per_sec REAL,
    ms INTEGER,
    status TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX extern_messages_chat ON extern_messages(chat_id, id);
  ALTER TABLE api_tokens ADD COLUMN keep_chats INTEGER NOT NULL DEFAULT 1;
  `,
  // R330: the key itself, encrypted, so its owner can copy a filled-in config later.
  `
  ALTER TABLE api_tokens ADD COLUMN token_enc TEXT;
  `,
  // R334: every model call in one place, with what it was for (services/usageLog.ts). What was counted before goes in too.
  `
  CREATE TABLE usage_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    owner_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    ref TEXT,
    name TEXT,
    token_id TEXT,
    provider_id TEXT NOT NULL,
    model TEXT NOT NULL,
    input INTEGER NOT NULL DEFAULT 0,
    output INTEGER NOT NULL DEFAULT 0,
    gen_ms REAL,
    cost REAL
  );
  CREATE INDEX usage_log_at ON usage_log(at);
  INSERT INTO usage_log (at, owner_id, kind, ref, provider_id, model, input, output, gen_ms, cost)
    SELECT unixepoch(u.at) * 1000, u.owner_id,
      CASE WHEN u.owner_id = 'hivetest-user' THEN 'own' WHEN u.node_type = 'api' THEN 'api' ELSE 'workflow' END,
      CASE WHEN u.node_type = 'api' THEN (SELECT m.chat_id FROM extern_messages m JOIN extern_chats c ON c.id = m.chat_id
          WHERE c.owner_id = u.owner_id AND m.tokens = u.output_tokens AND ABS(m.at + COALESCE(m.ms, 0) - unixepoch(u.at) * 1000) < 5000 LIMIT 1)
        ELSE (SELECT r.canvas_id FROM runs r WHERE r.id = u.run_id) END,
      u.provider_id, u.model, u.input_tokens, u.output_tokens, u.gen_ms, u.cost
    FROM run_usage u;
  UPDATE usage_log SET name = (SELECT client FROM extern_chats WHERE id = ref) WHERE kind = 'api' AND ref IS NOT NULL;
  INSERT INTO usage_log (at, owner_id, kind, ref, provider_id, model, input, output)
    SELECT unixepoch(at) * 1000, owner_id, CASE WHEN owner_id = 'hivetest-user' THEN 'own' ELSE 'chat' END, chat_id, '', model, input, output
    FROM (SELECT m.created_at AS at, c.owner_id, c.id AS chat_id,
        CASE WHEN json_valid(m.meta) THEN json_extract(m.meta, '$.stats.model') END AS model,
        CASE WHEN json_valid(m.meta) THEN COALESCE(json_extract(m.meta, '$.stats.inputTokens'), 0) END AS input,
        CASE WHEN json_valid(m.meta) THEN json_extract(m.meta, '$.stats.outputTokens') END AS output
      FROM chat_messages m JOIN chats c ON c.id = m.chat_id WHERE m.role = 'assistant')
    WHERE output > 0 AND model IS NOT NULL AND unixepoch(at) IS NOT NULL;
  `,
  // R335: external chats go into the memory after a day: when, and which file there.
  `
  ALTER TABLE extern_chats ADD COLUMN archived_at INTEGER;
  ALTER TABLE extern_chats ADD COLUMN archive_path TEXT;
  `,
  // R338: pictures, music and 3D models asked by a program, and model downloads (services/outsideJobs.ts). may: what a key may make.
  `
  CREATE TABLE outside_jobs (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_id TEXT,
    client TEXT NOT NULL,
    kind TEXT NOT NULL,
    input TEXT NOT NULL,
    status TEXT NOT NULL,
    note TEXT,
    files TEXT NOT NULL DEFAULT '[]',
    error TEXT,
    tries INTEGER NOT NULL DEFAULT 0,
    made_at INTEGER NOT NULL,
    ended_at INTEGER,
    extern_id INTEGER
  );
  CREATE INDEX outside_jobs_status ON outside_jobs(status, made_at);
  ALTER TABLE api_tokens ADD COLUMN may TEXT NOT NULL DEFAULT '';
  `,
  // R355: what a failure belongs to (an outside chat, question or job), and when that got its answer after all.
  `
  ALTER TABLE error_log ADD COLUMN ref TEXT;
  ALTER TABLE error_log ADD COLUMN solved_at TEXT;
  `,
  // R356: every job ComfyUI did (ms is empty until it is finished); files only for jobs sent through HiveMind.
  `
  CREATE TABLE comfy_log (
    id TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    ms INTEGER,
    ok INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL DEFAULT 'other',
    model TEXT NOT NULL DEFAULT '',
    made INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    owner_id TEXT,
    token_id TEXT,
    files TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX comfy_log_at ON comfy_log(at);
  CREATE INDEX comfy_log_token ON comfy_log(token_id);
  `,
];

// Wait up to 15 s for a lock instead of failing at once: a restart racing another reader of the file (a backup, a
// `docker exec` query) crashed the server at start with "database is locked" and left it down (2026-12-06).
export function openDb(file: string, waitMs = 15_000): DatabaseSync {
  const d = new DatabaseSync(file, { timeout: waitMs });
  d.exec(`PRAGMA busy_timeout = ${Math.round(waitMs)}; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;`);
  return d;
}
export const db = openDb(join(config.dataDir, 'hivemind.db'));

const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
for (let i = version; i < MIGRATIONS.length; i++) {
  db.exec('BEGIN');
  try {
    db.exec(MIGRATIONS[i]);
    db.exec(`PRAGMA user_version = ${i + 1}`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Full-text search over memory (Memory blocks in search mode): an FTS5 table kept in sync by triggers.
 * Created outside the migrations because a SQLite build without FTS5 must still start; then
 * hasFts is false and search falls back to BM25 in JavaScript.
 */
export const hasFts = (() => {
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'memory_fts'").get()) return true;
    db.exec('BEGIN');
    try {
      db.exec(`
        CREATE VIRTUAL TABLE memory_fts USING fts5(text, content='memory', content_rowid='id', tokenize='porter unicode61');
        CREATE TRIGGER memory_fts_ai AFTER INSERT ON memory BEGIN
          INSERT INTO memory_fts(rowid, text) VALUES (new.id, new.text);
        END;
        CREATE TRIGGER memory_fts_ad AFTER DELETE ON memory BEGIN
          INSERT INTO memory_fts(memory_fts, rowid, text) VALUES ('delete', old.id, old.text);
        END;
        CREATE TRIGGER memory_fts_au AFTER UPDATE OF text ON memory BEGIN
          INSERT INTO memory_fts(memory_fts, rowid, text) VALUES ('delete', old.id, old.text);
          INSERT INTO memory_fts(rowid, text) VALUES (new.id, new.text);
        END;
        INSERT INTO memory_fts(memory_fts) VALUES ('rebuild');
      `);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return true;
  } catch (err) {
    console.warn(`SQLite has no FTS5 (${(err as Error).message}); memory search uses the built-in BM25 instead`);
    return false;
  }
})();

export function getSetting(key: string): string | undefined {
  return (db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value;
}

export function setSetting(key: string, value: string): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}
