// Constants (constants.io): a catalog of AI tools behind one MCP server. The same
// `constants` connection serves images, video, music and speech, whether it holds an
// API key (`wk_…`) or a signed-in Constants account (OAuth access token).
//
// Every model below runs one built-in Constants tool through the broker tool
// `constants_execute_tool`; the tool names are the stable aliases Constants lists in
// `tools/list` (create_image, create_video, …), not the per-account hashed names that
// `constants_search_tools` returns.

export const CONSTANTS_MCP_URL = "https://www.constants.io/api/mcp";

/** The Constants tool a model runs, and the arguments that model always sends. */
export interface ConstantsToolBinding {
  tool: string;
  fixedArguments?: Record<string, unknown>;
}

/** Aspect ratios `create_image` accepts. */
export const CONSTANTS_IMAGE_RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"];
/** Aspect ratios `create_video` accepts besides `auto` / `adaptive`. */
export const CONSTANTS_VIDEO_RATIOS = ["16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "1:1", "21:9"];
export const CONSTANTS_VIDEO_RESOLUTIONS = ["1080p", "720p", "480p"];

export const CONSTANTS_IMAGE_TOOLS: Record<string, ConstantsToolBinding> = {
  "ai-image": { tool: "create_image" },
};

export const CONSTANTS_VIDEO_TOOLS: Record<string, ConstantsToolBinding> = {
  "video-grok-imagine": { tool: "create_video", fixedArguments: { model: "grok-imagine" } },
  "video-grok-imagine-1.5": { tool: "create_video", fixedArguments: { model: "grok" } },
  "video-omni": { tool: "create_video", fixedArguments: { model: "omni" } },
  "video-seedance": { tool: "create_video", fixedArguments: { model: "seedance" } },
  "ugc-video": { tool: "create_ugc_video" },
  "video-captions": { tool: "add_video_captions" },
};

export const CONSTANTS_MUSIC_TOOLS: Record<string, ConstantsToolBinding> = {
  "ai-music": { tool: "create_song" },
};

export const CONSTANTS_SPEECH_TOOLS: Record<string, ConstantsToolBinding> = {
  podcast: { tool: "create_podcast" },
};

const PROVIDER_BASE = {
  id: "constants",
  alias: "cst",
  baseUrl: CONSTANTS_MCP_URL,
  authType: "apikey",
  authHeader: "bearer",
} as const;

export const CONSTANTS_IMAGE_PROVIDER = {
  ...PROVIDER_BASE,
  format: "constants-image",
  models: [{ id: "ai-image", name: "Constants AI Image", inputModalities: ["text", "image"] }],
  // Sent as the nearest supported aspect ratio.
  supportedSizes: ["1024x1024", "1792x1024", "1024x1792", "1536x1024", "1024x1536"],
};

export const CONSTANTS_VIDEO_PROVIDER = {
  ...PROVIDER_BASE,
  format: "constants-video",
  models: [
    { id: "video-grok-imagine", name: "Constants Video (Grok Imagine)" },
    { id: "video-grok-imagine-1.5", name: "Constants Video (Grok Imagine 1.5)" },
    { id: "video-omni", name: "Constants Video (Omni, lip-synced)" },
    { id: "video-seedance", name: "Constants Video (Seedance)" },
    { id: "ugc-video", name: "Constants UGC Try-On Video" },
    { id: "video-captions", name: "Constants Add Captions to Video" },
  ],
};

export const CONSTANTS_MUSIC_PROVIDER = {
  ...PROVIDER_BASE,
  format: "constants-music",
  models: [{ id: "ai-music", name: "Constants AI Music" }],
};

export const CONSTANTS_SPEECH_PROVIDER = {
  ...PROVIDER_BASE,
  format: "constants-tts",
  models: [{ id: "podcast", name: "Constants AI Podcast (2 hosts)" }],
};
