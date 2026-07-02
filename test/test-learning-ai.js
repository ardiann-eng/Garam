/**
 * Test the dedicated learning AI provider.
 * Run: node test/test-learning-ai.js
 */

import OpenAI from "openai";
import { config } from "../config.js";

function maskKey(key) {
  if (!key) return "missing";
  return `${key.slice(0, 6)}...${key.slice(-4)}`;
}

async function main() {
  const provider = config.learningAi;
  if (!provider?.enabled) {
    throw new Error("learningAi is disabled. Set learningAiEnabled=true.");
  }
  if (!provider.baseUrl) throw new Error("learningAiBaseUrl is required.");
  if (!provider.apiKey) throw new Error("learningAiApiKey is required.");
  if (!provider.model) throw new Error("learningAiModel is required.");

  const client = new OpenAI({
    baseURL: provider.baseUrl,
    apiKey: provider.apiKey,
    timeout: 60_000,
  });

  console.log("Testing learning AI provider");
  console.log(`  baseUrl: ${provider.baseUrl}`);
  console.log(`  model: ${provider.model}`);
  console.log(`  apiKey: ${maskKey(provider.apiKey)}`);

  const response = await client.chat.completions.create({
    model: provider.model,
    temperature: 0,
    max_tokens: 256,
    messages: [
      {
        role: "user",
        content: "Reply with exactly: learning-ai-ok",
      },
    ],
  });

  const content = response.choices?.[0]?.message?.content?.trim() || "";
  console.log(`  response: ${content}`);
  if (!content.toLowerCase().includes("learning-ai-ok")) {
    throw new Error(`Unexpected learning AI response: ${content}`);
  }
  console.log("Learning AI test passed");
}

main().catch((error) => {
  console.error(`Learning AI test failed: ${error.message}`);
  process.exitCode = 1;
});
