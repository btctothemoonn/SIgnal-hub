export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
export const OPENAI_BASE_URL = "https://api.openai.com/v1";

// Check both values before reusing a homepage credential for another feature.
export function isDedicatedAiEndpoint(baseUrl: string, model: string) {
  return model.startsWith("gemini-")
    ? baseUrl === GEMINI_BASE_URL
    : baseUrl === OPENAI_BASE_URL;
}
