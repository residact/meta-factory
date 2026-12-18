import { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import type { Provider } from "@earendil-works/pi-ai/models";

interface Native {
  provider: Provider;
  label: string;
  type: "oauth" | "api";
  env?: string;
}

const entries: Native[] = [
  { provider: githubCopilotProvider(), label: "GitHub Copilot", type: "oauth", env: "COPILOT_GITHUB_TOKEN" },
  { provider: openaiCodexProvider(), label: "OpenAI Codex", type: "oauth" },
  { provider: openaiProvider(), label: "OpenAI API", type: "api", env: "OPENAI_API_KEY" },
  { provider: anthropicProvider(), label: "Anthropic Claude", type: "api", env: "ANTHROPIC_API_KEY" },
  { provider: googleProvider(), label: "Google Gemini", type: "api", env: "GEMINI_API_KEY" },
  { provider: openrouterProvider(), label: "OpenRouter", type: "api", env: "OPENROUTER_API_KEY" },
];

export const nativeProviders = new Map(entries.map(entry => [entry.provider.id, entry]));
