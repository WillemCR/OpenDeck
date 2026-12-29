import type { Channel } from './channels.ts';

export type RunStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export type RunTrigger = 'user' | 'schedule' | 'agent' | 'system' | 'channel' | 'team';

export type ContainerState =
  | 'missing'
  | 'created'
  | 'running'
  | 'restarting'
  | 'paused'
  | 'exited'
  | 'dead'
  | 'unknown';

export interface McpServerConfig {
  /** Stable id; secrets are stored under it so renaming keeps them. */
  id?: string;
  name: string;
  /** "http" for remote servers (Composio, hosted MCP), "stdio" for a command inside the agent's computer. */
  type: 'http' | 'sse' | 'stdio';
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  enabled: boolean;
  /** How the agent signs in: nothing, an API key or access token, or the owner's account (OAuth). */
  auth?: 'none' | 'token' | 'oauth';
  /** Header (remote servers) or environment variable (commands) that carries the key. Default Authorization. */
  tokenName?: string;
  /** Set by AgentDeck when a key is stored; the key itself never leaves the server. */
  hasToken?: boolean;
  /** Write-only: a new key to store. */
  token?: string;
}

export interface Agent {
  id: string;
  workspaceId: string;
  slug: string;
  name: string;
  role: string;
  persona: string;
  model: string;
  color: string;
  desired: 'running' | 'stopped';
  mcpServers: McpServerConfig[];
  composioEnabled: boolean;
  browserEnabled: boolean;
  /** Its own Docker computer (true), or the workspace's shared computer (false). Set when the agent is created. */
  ownComputer: boolean;
  /** Shows the Storyboard tab: scenes of real footage, reference images and prompts on a timeline. */
  storyboardEnabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export type StoryboardAspect = '16:9' | '9:16' | '1:1' | '4:5';
export type MediaKind = 'video' | 'image' | 'audio';

/** A file kept with a storyboard: raw footage, a reference image, a frame the agent made public, or music. */
export interface StoryboardMedia {
  id: string;
  name: string;
  kind: MediaKind;
  size: number;
  /** Seconds, for video and audio. */
  duration: number | null;
  width: number | null;
  height: number | null;
  /** Who added it. */
  source: 'owner' | 'agent';
  createdAt: number;
}

/** A piece of audio on the timeline. */
export interface AudioClip {
  id: string;
  mediaId: string;
  /** Where it starts on the timeline, in seconds. */
  start: number;
  /** Seconds into the audio file where it starts playing. */
  trimIn: number;
  /** How long it plays; null = to the end of the file (or of the video). */
  length: number | null;
  /** 0 = silent, 1 = as recorded, up to 2. */
  volume: number;
  fadeIn: number;
  fadeOut: number;
}

export type SceneStatus = 'draft' | 'queued' | 'rendering' | 'done' | 'failed';

export interface Scene {
  id: string;
  title: string;
  /** What should happen in the shot, and how it should look. */
  prompt: string;
  /** The raw footage this scene is based on. */
  shotId: string | null;
  /** The part of the raw shot to use, in seconds. */
  trimIn: number;
  trimOut: number | null;
  /** Reference images for look, character, product or framing. */
  refIds: string[];
  /** Target length in seconds when there is no raw shot (or to override it). */
  duration: number;
  /** How this scene meets the next one. */
  transition: 'cut' | 'fade' | 'dissolve';
  /** Level of the scene's own sound (its generated clip's, or else the raw shot's): 0 = muted, 1 = as recorded, up to 2. */
  sound: number;
  /** The Higgsfield model this scene renders with; null = the storyboard's default. */
  model: string | null;
  /** Settings for that model the owner picked (resolution, audio, genre…). */
  modelOptions: Record<string, string | number | boolean>;
  /** What the agent will send to Higgsfield, written after studying the footage and references. */
  plan: ScenePlan | null;
  status: SceneStatus;
  /** The generated clip, a path on the agent's computer. */
  output: string | null;
  note: string | null;
  updatedAt: number;
}

/** The agent's plan for a scene: the engineered Higgsfield prompt and settings, and what it saw. */
export interface ScenePlan {
  prompt: string;
  model: string;
  options: Record<string, string | number | boolean>;
  /** What the agent saw in the footage and references, and why it chose this prompt and these settings. */
  notes: string;
  by: 'agent' | 'owner';
  /** The scene as it was when planned (see planBasis); a different value means the scene changed since. */
  basis: string;
  at: number;
}

export interface Storyboard {
  id: string;
  agentId: string;
  title: string;
  aspect: StoryboardAspect;
  /** The look and feel that runs through every scene. */
  brief: string;
  /** @deprecated Older storyboards had one music file; it becomes an audio clip at 0 s. */
  musicId?: string | null;
  /** Music, voice-over and sound effects laid on the timeline under the scenes. */
  audio: AudioClip[];
  scenes: Scene[];
  /** The Higgsfield model scenes render with unless they pick their own; null = Seedance 2.5. */
  model: string | null;
  media: StoryboardMedia[];
  status: 'draft' | 'rendering' | 'done' | 'failed';
  /** While status is "rendering": whether the agent is only planning (no credits) or rendering. */
  mode?: 'plan' | 'render';
  /** AgentDeck is cutting the final video (scenes, sound and audio) right now. */
  exporting?: boolean;
  /** The finished video, a path on the agent's computer. */
  final: string | null;
  runId: string | null;
  /** The chat where renders of this storyboard run. */
  threadId: string | null;
  note: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AgentStatus {
  agentId: string;
  container: ContainerState;
  health: 'healthy' | 'unhealthy' | 'starting' | 'none';
  desktopPort: number | null;
  startedAt: string | null;
  busy: boolean;
  queued: number;
  lastError: string | null;
}

export interface Thread {
  id: string;
  agentId: string;
  title: string;
  kind: 'chat' | 'schedule' | 'agent' | 'channel' | 'team';
  peer: string | null;
  sessionId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface Attachment {
  name: string;
  /** Path inside the agent's computer. */
  path: string;
  size: number;
}

export interface Message {
  id: string;
  threadId: string;
  role: 'user' | 'assistant' | 'agent' | 'system' | 'error';
  author: string;
  content: string;
  runId: string | null;
  attachments: Attachment[];
  createdAt: number;
}

export interface Run {
  id: string;
  agentId: string;
  threadId: string;
  trigger: RunTrigger;
  triggerRef: string | null;
  parentRunId: string | null;
  depth: number;
  prompt: string;
  status: RunStatus;
  error: string | null;
  result: string | null;
  costUsd: number | null;
  durationMs: number | null;
  numTurns: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export type RunEventType =
  | 'init'
  | 'text'
  | 'thinking'
  | 'tool_use'
  | 'tool_result'
  | 'result'
  | 'stderr'
  | 'status'
  | 'error';

export interface RunEvent {
  id: number;
  runId: string;
  seq: number;
  type: RunEventType;
  summary: string;
  data: unknown;
  createdAt: number;
}

export interface Schedule {
  id: string;
  agentId: string;
  name: string;
  cron: string;
  timezone: string | null;
  prompt: string;
  enabled: boolean;
  createdBy: string;
  lastRunAt: number | null;
  nextRunAt: number | null;
  createdAt: number;
}

export interface Notification {
  id: string;
  agentId: string | null;
  level: 'info' | 'success' | 'warning' | 'error';
  title: string;
  body: string;
  runId: string | null;
  read: boolean;
  createdAt: number;
}

export interface LogEntry {
  time: number;
  level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
  msg: string;
  component?: string;
  agentId?: string;
  runId?: string;
  [key: string]: unknown;
}

/** A person signed in to OpenDeck with their OpenAI (ChatGPT) account. */
export interface User {
  id: string;
  email: string;
  name: string;
  /** ChatGPT plan, from the sign-in (plus, pro, team...). */
  plan: string;
  role: 'admin' | 'user';
  status: 'active' | 'pending' | 'disabled';
  createdAt: number;
  lastSeenAt: number;
}

/** What the dashboard knows about the person using it. */
export interface Me {
  user: User;
  agentLimit: number;
  agentCount: number;
}

/** Platform settings only admins see and change. */
/** One question in the beta feedback wizard, written from what that person did. */
export interface FeedbackQuestion {
  /** Stable across visits (e.g. "agent:<id>"), so answers carry over. */
  id: string;
  /** scale: 1 to 5, with optional chips and a note. single: pick one. choice: pick several. text: free text. */
  kind: 'scale' | 'single' | 'choice' | 'text';
  title: string;
  /** A line or two of their own activity shown under the question. */
  context?: string;
  /** Labels for 1 to 5 on a scale question. */
  scale?: string[];
  options?: Array<[string, string]>;
  /** Most options they may pick. */
  max?: number;
  /** Placeholder for the optional note under the question. */
  placeholder?: string;
}

export interface FeedbackItemAnswer {
  rating?: number | null;
  picks?: string[];
  text?: string;
}

export interface FeedbackAnswers {
  items: Record<string, FeedbackItemAnswer>;
  contactOk: boolean;
}

export interface FeedbackEntry {
  answers: FeedbackAnswers;
  /** The questions as they were worded when answered. */
  questions: FeedbackQuestion[];
  /** The wizard step they were on, so it reopens where they left off. */
  step: number;
  status: 'draft' | 'submitted';
  updatedAt: number;
  submittedAt: number | null;
}

export interface FeedbackState {
  /** Chat messages they have sent to their agents. */
  messages: number;
  /** Different days they sent at least one. */
  activeDays: number;
  /** Active days before it asks. */
  threshold: number;
  /** Open the wizard now, without being asked. */
  prompt: boolean;
  questions: FeedbackQuestion[];
  feedback: FeedbackEntry | null;
}

export interface AdminFeedback extends FeedbackEntry {
  userId: string;
  name: string;
  email: string;
  messages: number;
  activeDays: number;
}

export interface AdminView {
  /** activeDays: different days they chatted with their agents (feedback is asked for after a few). */
  users: Array<User & { agents: number; workspaces: number; activeDays: number }>;
  signupMode: 'open' | 'approval' | 'closed';
  agentLimit: number;
}

export interface SettingsView {
  composioKeySet: boolean;
  composioKeyHint: string | null;
  /** "connect": a ck_ consumer key, accounts shared by all agents. "project": an ak_ key, accounts per agent. */
  composioMode: 'connect' | 'project' | null;
  defaultModel: string;
  maxRunMinutes: number;
  agentMemoryMb: number;
  maxComputers: number;
  computersPerPerson: number;
  idleMinutes: number;
  agentCpus: number;
  publicUrl: string;
  imageReady: boolean;
  imageName: string;
}

export interface FileEntry {
  name: string;
  path: string;
  type: 'file' | 'dir' | 'link' | 'other';
  size: number;
  modifiedAt: number;
}

export type BusEvent =
  | { type: 'run'; run: Run }
  | { type: 'run_event'; event: RunEvent; agentId: string; threadId: string }
  | { type: 'message'; message: Message; agentId: string }
  | { type: 'agent'; agent: Agent }
  | { type: 'agent_deleted'; agentId: string }
  | { type: 'status'; status: AgentStatus }
  | { type: 'notification'; notification: Notification }
  | { type: 'log'; entry: LogEntry }
  | { type: 'thread'; thread: Thread }
  | { type: 'schedule'; schedule: Schedule }
  | { type: 'channel'; channel: Channel }
  | { type: 'channel_deleted'; channelId: string }
  | { type: 'image_build'; line: string; done?: boolean; ok?: boolean }
  | { type: 'memory'; memory: Memory }
  | { type: 'memory_deleted'; memoryId: string }
  | { type: 'team'; team: Team }
  | { type: 'team_deleted'; teamId: string }
  | { type: 'team_message'; message: TeamMessage }
  | { type: 'task'; task: Task }
  | { type: 'workspace'; workspace: Workspace }
  | { type: 'workspace_deleted'; workspaceId: string }
  | { type: 'storyboard'; storyboard: Storyboard }
  | { type: 'storyboard_deleted'; storyboardId: string; agentId: string };

export type MemoryKind = 'fact' | 'preference' | 'correction' | 'person' | 'procedure' | 'style';
export const MEMORY_KINDS: { kind: MemoryKind; label: string; hint: string }[] = [
  { kind: 'preference', label: 'Preference', hint: 'How the owner likes things done' },
  { kind: 'correction', label: 'Correction', hint: 'A mistake not to repeat' },
  { kind: 'fact', label: 'Fact', hint: 'Something true about the owner, the business or the world' },
  { kind: 'person', label: 'Person', hint: 'Who someone is and how to deal with them' },
  { kind: 'procedure', label: 'How-to', hint: 'A way of doing a task that works' },
  { kind: 'style', label: 'Voice', hint: "How the owner writes and talks" },
];

/** Something an agent learned. agentId null means every agent shares it. */
export interface Memory {
  id: string;
  workspaceId: string;
  agentId: string | null;
  kind: MemoryKind;
  content: string;
  pinned: boolean;
  createdBy: string;
  source: string | null;
  uses: number;
  lastUsedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface Team {
  id: string;
  workspaceId: string;
  name: string;
  goal: string;
  leadId: string;
  memberIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface TeamMessage {
  id: string;
  teamId: string;
  /** owner, an agent id, or system */
  authorKind: 'owner' | 'agent' | 'system';
  authorId: string | null;
  authorName: string;
  content: string;
  taskId: string | null;
  runId: string | null;
  createdAt: number;
}

export type TaskStatus = 'open' | 'working' | 'done' | 'failed' | 'cancelled';

export interface Task {
  id: string;
  teamId: string | null;
  fromId: string | null;
  fromName: string;
  assigneeId: string;
  title: string;
  brief: string;
  status: TaskStatus;
  result: string | null;
  runId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface Skill {
  name: string;
  description: string;
  content: string;
  /** Every file in the skill folder, SKILL.md included. */
  files?: string[];
  /** Files the agent can run (scripts). */
  scripts?: string[];
}

export interface ImageGenStatus {
  /** The image generation computer exists and Codex is installed in it. */
  available: boolean;
  signedIn: boolean;
  account?: string;
  /** A device sign-in waiting for the owner to approve it. */
  login?: { url: string; code: string; expiresAt: number };
  error?: string;
  busy: number;
}

/** The workspace every install starts with, and where data from before workspaces lives. */
export const DEFAULT_WORKSPACE = 'default';

/** A separate set of agents, teams and shared memory. Agents only see peers in their own workspace. */
export interface Workspace {
  id: string;
  name: string;
  description: string;
  color: string;
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceSummary extends Workspace {
  agents: number;
  teams: number;
  memories: number;
}

/** What to bring along when agents are cloned into a workspace. */
export interface CloneOptions {
  /** Each agent's private memories. */
  memories: boolean;
  /** The source workspace's shared memories. */
  sharedMemories: boolean;
  /** Skills in each agent's ~/.claude/skills. */
  skills: boolean;
  /** Everything in each agent's ~/workspace folder. */
  files: boolean;
  /** Schedules, copied paused so the same job never runs twice. */
  schedules: boolean;
  /** Teams whose members are all being cloned. */
  teams: boolean;
}
