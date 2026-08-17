import OpenAI from "openai";
import type { LinkedEntity } from "./types";
import { callBedrockStructured } from "./bedrock.mjs";
import { env, hasLlm, llmProviderChain } from "./collectors/env";

// ── Model-read lineage, held to the same evidence rule as everything else ─────
// The regex floor in lineage.ts catches the stereotyped phrases for free. This
// reads the rest — the prose way a company narrates "we grew out of ...", "the
// business was earlier run under ...", a predecessor named three sentences from
// the word that signals it. A model is good at that and bad at resisting the
// urge to add what it already knows, so the one rule that matters is enforced
// here in code, not asked for in the prompt: every predecessor it returns must
// come with a quote that is ACTUALLY on the page, checked below, or it is
// dropped. A model that cannot show the sentence has not read it.

interface Extracted {
  predecessors: Array<{ name: string; quote: string; relationship?: string }>;
}

/** Predecessors a model reads out of the company's own pages, each proven by a
 *  verbatim quote from the page it was read from. */
export async function extractLineageWithModel(
  company: string,
  articles: Array<{ url: string; text: string; title?: string }>,
): Promise<LinkedEntity[]> {
  if (!hasLlm() || articles.length === 0) return [];

  const out: LinkedEntity[] = [];
  const seen = new Set<string>();

  for (const article of articles) {
    let parsed: Extracted;
    try {
      parsed = await askModel(company, article);
    } catch {
      continue; // one unreadable page costs its lineage, not the batch
    }
    const haystack = normalise(article.text);
    for (const p of parsed.predecessors ?? []) {
      const name = (p?.name ?? "").trim();
      const quote = (p?.quote ?? "").trim();
      if (!name || name.length < 2 || !quote) continue;
      // The evidence gate: the quote must be on the page, not a paraphrase.
      if (!haystack.includes(normalise(quote))) continue;
      // Not the company describing itself — that is not a predecessor.
      if (normalise(name) === normalise(company)) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        name,
        kind: "company",
        linkType: "brand-lineage",
        via: [company],
        hop: 1,
        note: quote.slice(0, 280),
        url: article.url,
      });
    }
  }

  return out;
}

/** Loosen whitespace and case so a quote that differs only in spacing from the
 *  page still counts as present — but nothing more; the words must match. */
function normalise(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

async function askModel(company: string, article: { url: string; text: string; title?: string }): Promise<Extracted> {
  const system = [
    "You read a company's OWN web page and extract only the predecessor entities, former names, or parent groups the page itself discloses.",
    "Rules:",
    "1. Use ONLY this page's text. Never add a company you happen to know is related — an invented predecessor is far worse than none.",
    "2. For every predecessor, copy a short VERBATIM quote from the page that states the link. If you cannot quote it, do not return it.",
    "3. A predecessor is a DIFFERENT, older entity the company grew out of, was formerly named, was rebranded from, or is part of the group of. The company describing its own current self is not a predecessor.",
    "4. Include former names and abbreviations exactly as written (e.g. 'OLS').",
    "5. Return an empty list if the page discloses no predecessor. Most pages do not — that is the expected answer.",
  ].join("\n");

  const user = [
    `COMPANY: ${company}`,
    `PAGE TITLE: ${article.title ?? "(untitled)"}`,
    `PAGE URL: ${article.url}`,
    "",
    "PAGE TEXT:",
    article.text,
  ].join("\n");

  for (const provider of llmProviderChain()) {
    try {
      if (provider === "bedrock") {
        const { data } = await callBedrockStructured<Extracted>({
          system,
          user,
          toolName: "company_lineage",
          toolDescription: "Extract predecessor entities a company discloses on its own page, each with a verbatim quote.",
          schema: schema() as unknown as Record<string, unknown>,
          maxTokens: 800,
        });
        return data;
      }
      const client = new OpenAI({ apiKey: env.openaiApiKey, timeout: 40_000, maxRetries: 1 });
      const completion = await client.chat.completions.create({
        model: env.openaiModel,
        temperature: 0,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        response_format: { type: "json_schema", json_schema: { name: "company_lineage", strict: true, schema: schema() } },
      });
      const raw = completion.choices[0]?.message?.content;
      if (!raw) throw new Error("Empty response from the model.");
      return JSON.parse(raw) as Extracted;
    } catch {
      // try the next provider
    }
  }
  throw new Error("No LLM provider answered the lineage read.");
}

function schema() {
  return {
    type: "object",
    additionalProperties: false,
    required: ["predecessors"],
    properties: {
      predecessors: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["name", "quote", "relationship"],
          properties: {
            name: { type: "string" },
            quote: { type: "string" },
            relationship: { type: ["string", "null"] },
          },
        },
      },
    },
  };
}
