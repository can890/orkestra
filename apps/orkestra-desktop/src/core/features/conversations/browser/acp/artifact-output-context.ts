import { isFreeChatProjectId } from '@core/primitives/projects/api';

/** Presentation capability sent privately; never replaces the visible user request. */
export async function withArtifactOutputContext(
  context?: string | Promise<string | undefined>
): Promise<string> {
  const existing = await context;
  return [
    existing,
    [
      'Orkestra can display generated files directly in this conversation.',
      'ONLY embed final deliverables that the user explicitly asked to generate or view: use ![description](<absolute path>) for final images and [filename](<absolute path>) for final videos, audio, or PDFs.',
      'When you write a document the user asked for (a prompt, report, plan, notes or spec as Markdown, text, HTML, CSV or an Office file), link it once as [filename](<absolute path>), never only as a path in backticks: Orkestra shows it as a card and opens it in the side panel next to the conversation.',
      'Do NOT embed intermediate files, reference images, contact sheets, character sheets, or existing workspace images that you merely inspected during your work — mention them as plain filenames if needed.',
      'Use the path on the current machine. Only announce an output as ready after successful generation; do not invent a path or link.',
    ].join(' '),
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Serbest sohbetlerde projeye terfi aracını, taşınmış sohbetlerde ise güncel proje çalışma
 * dizinini gizli bağlam olarak ekler.
 */
export async function withProjectWorkspaceContext(
  params: {
    projectId: string;
    activeWorkspacePath?: string | null;
    conversationCwd?: string | null;
  },
  context?: string | Promise<string | undefined>
): Promise<string | undefined> {
  const existing = await context;
  let note: string | undefined;

  if (isFreeChatProjectId(params.projectId)) {
    note =
      'This conversation started as a free chat outside any project. Whenever the user asks to create a project folder/workspace for their idea (or move this chat to a project), call the orkestra-extras tool create_project_and_move_chat (or create_project to add a standalone project without moving this chat, or move_chat_to_project for an existing project) instead of only running mkdir: Sovra will register it under Projects in the sidebar where chats can be opened directly underneath.';
  } else if (
    params.activeWorkspacePath &&
    params.conversationCwd &&
    params.activeWorkspacePath.replace(/[\\/]+$/, '') !==
      params.conversationCwd.replace(/[\\/]+$/, '')
  ) {
    note = `The active Sovra project workspace for this conversation is now "${params.activeWorkspacePath}" (this chat was moved from "${params.conversationCwd}"). Create, edit, and run all project files and commands inside "${params.activeWorkspacePath}".`;
  }

  return [existing, note].filter(Boolean).join('\n\n') || undefined;
}
