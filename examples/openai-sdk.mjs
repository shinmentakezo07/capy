// Run the proxy first (npm start), then: node examples/openai-sdk.mjs "your question"
import OpenAI from "openai";

const baseURL = process.env.PROXY_URL ?? "http://127.0.0.1:8787/v1";
const apiKey = process.env.PROXY_API_KEY ?? "proxy-secret";

const client = new OpenAI({ baseURL, apiKey });
const question = process.argv.slice(2).join(" ") || "What is in this project?";

const stream = await client.chat.completions.create({
  model: process.env.CAPY_DEFAULT_MODEL || "default",
  stream: true,
  messages: [{ role: "user", content: question }],
});

let thread = null;
for await (const chunk of stream) {
  thread ??= chunk.capy_thread_id;
  process.stdout.write(chunk.choices[0]?.delta?.content ?? "");
}

console.log(`\n\nthread: ${thread}`);
