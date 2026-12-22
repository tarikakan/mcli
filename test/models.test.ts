import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { parseCliArgs, parseInlineInput } from "../src/cli-args.ts";
import {
  discoverModelsForAgent,
  getModelsForAgent,
  parseClaudeModelCatalog,
  parseClaudeStateModels,
  parseCliModelsOutput,
  parseCodexModelsCache,
  parseKimiTomlModels,
  resolveModelAlias,
} from "../src/models.ts";

describe("models & aliases", () => {
  it("resolves short aliases for claude, codex, deepseek, kimi", () => {
    assert.equal(resolveModelAlias("claude", "o"), "opus");
    assert.equal(resolveModelAlias("claude", "f"), "fable");
    assert.equal(resolveModelAlias("deepseek", "reasoner"), "deepseek-reasoner");
    assert.equal(resolveModelAlias("deepseek", "r1"), "deepseek-reasoner");
    assert.equal(resolveModelAlias("codex", "5.3"), "gpt-5.3-codex");
    assert.equal(resolveModelAlias("kimi", "thinking"), "kimi-k2-thinking");
    assert.equal(resolveModelAlias("claude", "claude-opus-4-6"), "claude-opus-4-6");
  });

  it("merges configured custom models ahead of presets without duplicates", () => {
    const models = getModelsForAgent("claude", {
      model: "opus",
      models: ["my-enterprise-model", "sonnet"],
    });
    assert.equal(models[0].id, "opus");
    assert.equal(models[1].id, "my-enterprise-model");
    const ids = models.map((m) => m.id);
    assert.equal(new Set(ids).size, ids.length);
  });

  it("parses --agent:model and --models on CLI and inline", () => {
    const cli = parseCliArgs(["--claude:opus", "--deepseek:reasoner", "compare"]);
    assert.deepEqual(cli.agents, ["claude", "deepseek"]);
    assert.deepEqual(cli.agentModels, {
      claude: "opus",
      deepseek: "deepseek-reasoner",
    });
    assert.equal(cli.prompt, "compare");

    const cliModels = parseCliArgs(["--models"]);
    assert.equal(cliModels.listModels, true);
    assert.deepEqual(cliModels.agents, []);

    const inlineModels = parseInlineInput("--models");
    assert.equal(inlineModels.listModels, true);
    assert.equal(inlineModels.switchOnly, false);
    assert.deepEqual(inlineModels.agents, []);

    const inlineFilteredModels = parseInlineInput("--codex --models");
    assert.equal(inlineFilteredModels.listModels, true);
    assert.deepEqual(inlineFilteredModels.agents, ["codex"]);

    const inline = parseInlineInput("--claude:opus --codex:o3 review this");
    assert.deepEqual(inline.agents, ["claude", "codex"]);
    assert.deepEqual(inline.agentModels, { claude: "opus", codex: "o3" });
    assert.equal(inline.prompt, "review this");

    const switchOnly = parseInlineInput("--deepseek:r1");
    assert.equal(switchOnly.switchOnly, true);
    assert.deepEqual(switchOnly.agents, ["deepseek"]);
    assert.deepEqual(switchOnly.agentModels, { deepseek: "deepseek-reasoner" });
  });

  it("parses Codex models_cache.json, Kimi config.toml, and CLI models output", () => {
    const codex = parseCodexModelsCache({
      models: [
        { slug: "gpt-6.1-sol", display_name: "GPT-6.1 Sol" },
        { id: "gpt-5.3-codex" },
      ],
    });
    assert.deepEqual(
      codex.map((m) => m.id),
      ["gpt-6.1-sol", "gpt-5.3-codex"],
    );

    const kimi = parseKimiTomlModels(
      `
default_model = "kimi-code/k3"
[models."kimi-code/k3"]
display_name = "K3"
[models."kimi-code/kimi-for-coding"]
model = "kimi-for-coding"
`,
      "~/.kimi/config.toml",
    );
    assert.ok(kimi.some((m) => m.id === "kimi-code/k3"));
    assert.ok(kimi.some((m) => m.id === "kimi-code/kimi-for-coding"));

    const agyOut = parseCliModelsOutput(
      "Available models:\n  * gemini-3-pro   Flagship Gemini\n  - claude-opus-4-6  Opus\n",
      "agy models",
    );
    assert.deepEqual(
      agyOut.map((m) => m.id),
      ["gemini-3-pro", "claude-opus-4-6"],
    );
  });

  it("discovers live DeepSeek models from GET /models", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          object: "list",
          data: [
            { id: "deepseek-chat", context_window: 128000 },
            { id: "deepseek-reasoner", context_window: 128000 },
            { id: "deepseek-v4-preview", context_window: 1000000 },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;

    try {
      const models = await discoverModelsForAgent(
        "deepseek",
        { apiKey: "test-key", baseUrl: "https://api.deepseek.com" },
        true,
      );
      assert.ok(models.some((m) => m.id === "deepseek-v4-preview" && m.source === "discovered"));
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("parses Claude account & published model-catalog caches and state caches", () => {
    const accountCatalog = parseClaudeModelCatalog({
      version: 2,
      fetchedAt: 2000,
      catalog: {
        surface: "cc",
        config: {
          id: "cc",
          models: [
            {
              id: "claude-opus-4-6",
              name: "Opus 4.6",
              section: "overflow",
              runtime: { max_input_tokens: 1000000 },
            },
            {
              id: "claude-fable-5-2",
              name: "Fable 5.2",
              description: "For your toughest challenges",
              section: "main",
              runtime: { max_input_tokens: 1000000 },
            },
            {
              id: "claude-haiku-4-5-20251001",
              name: "Haiku 4.5",
              section: "overflow",
              runtime: { max_input_tokens: 200000 },
            },
          ],
        },
      },
    });
    assert.deepEqual(
      accountCatalog.map((m) => m.id),
      ["claude-fable-5-2", "claude-opus-4-6", "claude-haiku-4-5-20251001"],
    );
    assert.match(accountCatalog[0].note ?? "", /Fable 5\.2.*1M ctx/);
    assert.match(accountCatalog[2].note ?? "", /200k ctx/);

    const published = parseClaudeModelCatalog({
      document: {
        surfaces: {
          cc: {
            model_selector_config: [
              {
                id: "cc",
                models: [
                  { id: "claude-opus-5-5", name: "Opus 5.5", section: "main" },
                  { id: "claude-sonnet-5-5", name: "Sonnet 5.5", section: "main" },
                ],
              },
            ],
          },
        },
      },
    });
    assert.deepEqual(
      published.map((m) => m.id),
      ["claude-opus-5-5", "claude-sonnet-5-5"],
    );

    const stateOnly = parseClaudeStateModels({
      orgModelDefaultCache: "claude-opus-5-5",
      additionalModelOptionsCache: [{ value: "claude-custom-1", label: "Custom 1" }],
      modelAccessCache: ["claude-beta-2"],
      additionalModelCostsCache: { "claude-legacy-4": { inputTokens: 5 } },
    });
    assert.deepEqual(
      stateOnly.map((m) => m.id),
      ["claude-opus-5-5", "claude-custom-1", "claude-beta-2"],
    );

    const stateWithCosts = parseClaudeStateModels(
      {
        additionalModelCostsCache: { "claude-legacy-4": { inputTokens: 5 } },
      },
      { includeCostsCache: true },
    );
    assert.deepEqual(
      stateWithCosts.map((m) => m.id),
      ["claude-legacy-4"],
    );
  });

  it("discovers Claude models from CLAUDE_CONFIG_DIR catalog cache, settings, and Anthropic API", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcli-claude-models-"));
    const catalogDir = path.join(tmpDir, "cache", "model-catalog");
    fs.mkdirSync(catalogDir, { recursive: true });

    try {
      fs.writeFileSync(
        path.join(tmpDir, "settings.json"),
        JSON.stringify({
          model: "opus[1m]",
          env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-5-5" },
        }),
      );
      // Older account catalog
      fs.writeFileSync(
        path.join(catalogDir, "old-account-cc.json"),
        JSON.stringify({
          fetchedAt: 1000,
          catalog: { config: { models: [{ id: "claude-stale-old", section: "main" }] } },
        }),
      );
      // Newer account catalog (should win over older account catalog & published catalog)
      fs.writeFileSync(
        path.join(catalogDir, "new-account-cc.json"),
        JSON.stringify({
          fetchedAt: 5000,
          catalog: {
            config: {
              models: [
                { id: "claude-opus-5-5", name: "Opus 5.5", section: "main", runtime: { max_input_tokens: 1000000 } },
                { id: "claude-fable-5-2", name: "Fable 5.2", section: "main", runtime: { max_input_tokens: 1000000 } },
                { id: "claude-sonnet-4-6", name: "Sonnet 4.6", section: "overflow" },
              ],
            },
          },
        }),
      );
      fs.writeFileSync(
        path.join(catalogDir, "published-abc.json"),
        JSON.stringify({
          fetchedAt: 2000,
          document: {
            surfaces: {
              cc: {
                model_selector_config: [{ models: [{ id: "claude-published-only" }] }],
              },
            },
          },
        }),
      );

      const discovered = await discoverModelsForAgent(
        "claude",
        { env: { CLAUDE_CONFIG_DIR: tmpDir } },
        true,
      );
      const ids = discovered.map((m) => m.id);
      assert.ok(ids.includes("opus[1m]"));
      assert.ok(ids.includes("claude-opus-5-5"));
      assert.ok(ids.includes("claude-fable-5-2"));
      assert.ok(ids.includes("claude-sonnet-4-6"));
      assert.ok(ids.includes("claude-haiku-5-5"));
      assert.ok(ids.includes("fable"));
      assert.ok(!ids.includes("claude-stale-old"));
      assert.ok(!ids.includes("claude-published-only"));

      // When account catalogs are removed, falls back to published-*.json
      fs.unlinkSync(path.join(catalogDir, "old-account-cc.json"));
      fs.unlinkSync(path.join(catalogDir, "new-account-cc.json"));
      const fromPublished = await discoverModelsForAgent(
        "claude",
        { env: { CLAUDE_CONFIG_DIR: tmpDir } },
        true,
      );
      assert.ok(fromPublished.some((m) => m.id === "claude-published-only" && m.source === "discovered"));

      // Live Anthropic API discovery when apiKey is configured
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            data: [{ id: "claude-api-live-model", display_name: "Claude API Live" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch;
      try {
        const withApi = await discoverModelsForAgent(
          "claude",
          { apiKey: "sk-ant-test", env: { CLAUDE_CONFIG_DIR: tmpDir } },
          true,
        );
        assert.ok(
          withApi.some(
            (m) =>
              m.id === "claude-api-live-model" &&
              m.source === "discovered" &&
              (m.note ?? "").includes("Anthropic API"),
          ),
        );
      } finally {
        globalThis.fetch = origFetch;
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
