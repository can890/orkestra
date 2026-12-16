import { CINETIC_CLI_TOOLS, CINETIC_GUIDE_KEYS } from '@core/features/cinetic/api/cinetic-model';

/** Ajanların ACP/TUI oturumunda gördüğü MCP sunucu adı. */
export const CINETIC_MCP_SERVER_NAME = 'orkestra-cinetic';

/** Paylaşılan RPC sunucusunda Cinetic araçlarının kimliği (`ORKESTRA_TOOLS_SERVER`). */
export const CINETIC_TOOLS_SERVER_ID = 'cinetic';

export const CINETIC_TOOLS_INSTRUCTIONS = [
  'Orkestra Cinetic v3: motion design studio for launch films, product demos, visual articles, kinetic typography, animated UI, VFX, sound curation, pacing checks, and export review.',
  '- Call cinetic_status first to inspect Python, FFmpeg, dependencies, and script paths; call cinetic_ensure_ready if the managed Python environment needs installation or repair.',
  '- Call cinetic_load_guide to read the bundled Cinetic v3 studio guides (start with "skill" and "effects", then "launch", "directing", "type-and-vfx", or "tools" as needed).',
  '- Call cinetic_suggest_sound to search the bundled editorial music and FX catalog without network access.',
  '- Call cinetic_run_tool to run bundled Cinetic CLI tools (fx_preview, tempo, review, study, rhythm, listen, lettering, sound) inside the project directory with the managed Python and FFmpeg environment.',
].join('\n');

export const CINETIC_TOOLS = [
  {
    name: 'cinetic_status',
    description:
      'Inspect the local Cinetic v3 runtime status: bundled skill/scripts paths, managed Python venv, installed/missing packages, FFmpeg/FFprobe availability, and synced agent skills.',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: {
          type: 'boolean',
          description: 'Re-probe Python, packages, FFmpeg, and skill directories when true.',
        },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Cinetic runtime status', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'cinetic_ensure_ready',
    description:
      'Prepare or repair the managed Cinetic v3 Python virtual environment (numpy, scipy, skia-python, uharfbuzz, opencv-python-headless) and sync bundled agent skills.',
    inputSchema: {
      type: 'object',
      properties: {
        force_reinstall: {
          type: 'boolean',
          description: 'Rebuild the managed venv from scratch and reinstall packages when true.',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'Prepare Cinetic runtime',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: 'cinetic_load_guide',
    description:
      'Load a bundled Cinetic v3 studio guide along with the active Python, scriptsDir, and FFmpeg runtime header.',
    inputSchema: {
      type: 'object',
      properties: {
        guide: {
          type: 'string',
          enum: [...CINETIC_GUIDE_KEYS],
          description:
            'Guide section to load (skill, launch, effects, directing, type-and-vfx, or tools).',
        },
      },
      required: ['guide'],
      additionalProperties: false,
    },
    annotations: { title: 'Load Cinetic guide', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'cinetic_suggest_sound',
    description:
      'Suggest editorial music or sound effect directions from the bundled Cinetic v3 catalog (local lookup, no network access).',
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['music', 'fx'],
          description: 'Catalog group to search: "music" or "fx".',
        },
        query: {
          type: 'string',
          maxLength: 200,
          description: 'Optional search words matched against title, artist, tags, and idea.',
        },
        prefer: {
          type: 'string',
          maxLength: 200,
          description:
            'Space-separated musical or material tags to rank higher before shortlisting.',
        },
        match: {
          type: 'string',
          maxLength: 200,
          description: 'Required words that must appear in matching catalog items.',
        },
        avoid: {
          type: 'array',
          items: { type: 'string', maxLength: 120 },
          maxItems: 20,
          description: 'Titles or artist names to exclude.',
        },
        shortlist: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: 'Maximum number of contrasting recordings to suggest.',
        },
      },
      required: ['kind'],
      additionalProperties: false,
    },
    annotations: { title: 'Suggest Cinetic sound', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'cinetic_run_tool',
    description:
      'Run one of the bundled Cinetic v3 Python CLI scripts (fx_preview, tempo, review, study, rhythm, listen, lettering, sound) inside a project working directory.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: {
          type: 'string',
          enum: [...CINETIC_CLI_TOOLS],
          description: 'Bundled Cinetic CLI script name (without .py).',
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 40,
          description: 'Command-line arguments passed directly to the Python script (no shell).',
        },
        cwd: {
          type: 'string',
          description:
            'Absolute working directory where the script runs. Defaults to the current conversation workspace path.',
        },
        timeout_seconds: {
          type: 'integer',
          minimum: 5,
          maximum: 300,
          description: 'Execution timeout in seconds (5 to 300, default 120).',
        },
      },
      required: ['tool'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Run Cinetic CLI tool',
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
] as const;
