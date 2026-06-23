// 中国版 CodeBuddy 可用模型（来源：product.internal.json）
// credits 为每模型相对积分倍率（仅展示用）
export interface ModelInfo {
  id: string;
  name: string;
  credits: string;
  context: number;
  reasoning: boolean;
  multimodal: boolean;
}

export const MODELS: ModelInfo[] = [
  { id: "glm-5.1", name: "GLM-5.1", credits: "x1.06", context: 200000, reasoning: true, multimodal: false },
  { id: "glm-5.0", name: "GLM-5.0", credits: "x0.80", context: 200000, reasoning: true, multimodal: false },
  { id: "glm-5.0-turbo", name: "GLM-5.0-Turbo", credits: "x0.95", context: 200000, reasoning: true, multimodal: false },
  { id: "glm-5v-turbo", name: "GLM-5v-Turbo", credits: "x0.95", context: 200000, reasoning: true, multimodal: true },
  { id: "glm-4.7", name: "GLM-4.7", credits: "x0.23", context: 200000, reasoning: true, multimodal: false },
  { id: "glm-4.6", name: "GLM-4.6", credits: "x0.23", context: 168000, reasoning: true, multimodal: false },
  { id: "glm-4.6v", name: "GLM-4.6V", credits: "x0.11", context: 128000, reasoning: true, multimodal: true },
  { id: "deepseek-v4-pro", name: "Deepseek-V4-Pro", credits: "x0.16", context: 1000000, reasoning: true, multimodal: true },
  { id: "deepseek-v4-flash", name: "Deepseek-V4-Flash", credits: "x0.06", context: 1000000, reasoning: true, multimodal: true },
  { id: "deepseek-v3-2-volc", name: "DeepSeek-V3.2", credits: "x0.29", context: 96000, reasoning: true, multimodal: false },
  { id: "kimi-k2.6", name: "Kimi-K2.6", credits: "x0.54", context: 256000, reasoning: true, multimodal: true },
  { id: "kimi-k2.5", name: "Kimi-K2.5", credits: "x0.45", context: 164000, reasoning: true, multimodal: true },
  { id: "kimi-k2-thinking", name: "Kimi-K2-Thinking", credits: "x0.54", context: 164000, reasoning: true, multimodal: false },
  { id: "minimax-m3-play", name: "MiniMax-M3", credits: "x0.25", context: 512000, reasoning: true, multimodal: true },
  { id: "minimax-m2.7", name: "MiniMax-M2.7", credits: "x0.26", context: 200000, reasoning: true, multimodal: true },
  { id: "minimax-m2.5", name: "MiniMax-M2.5", credits: "x0.18", context: 200000, reasoning: true, multimodal: false },
  { id: "hy3-preview-agent", name: "Hy3 preview", credits: "x0.04", context: 192000, reasoning: true, multimodal: true },
  { id: "hunyuan-chat", name: "Hunyuan-Turbos", credits: "x0.10", context: 200000, reasoning: false, multimodal: false },
];

export const MODEL_IDS = new Set(MODELS.map((m) => m.id));
