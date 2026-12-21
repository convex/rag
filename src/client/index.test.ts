import { describe, expect, test } from "vitest";
import { RAG, vEntryId, type EntryId } from "./index.js";
import { v } from "convex/values";
import {
  defineSchema,
  type GenericActionCtx,
  type GenericDataModel,
} from "convex/server";
import { defineTestApp } from "convex-test";
import componentTest from "../test.js";
import { openai } from "@ai-sdk/openai";
import { MockLanguageModelV4 } from "ai/test";

// The schema for the tests
const schema = defineSchema({});
const app = defineTestApp({
  schema,
  components: {
    rag: componentTest,
  },
});

const rag = new RAG(app.components.rag, {
  embeddingDimension: 1536,
  textEmbeddingModel: openai.embedding("text-embedding-3-small"),
  filterNames: ["simpleString", "arrayOfStrings", "customObject"],
});

const findEntryByContentHash = app.query({
  args: { namespace: v.string(), key: v.string(), contentHash: v.string() },
  handler: async (ctx, args) => {
    return rag.findEntryByContentHash(ctx, {
      namespace: args.namespace,
      key: args.key,
      contentHash: args.contentHash,
    });
  },
});

const add = app.mutation({
  args: {
    key: v.string(),
    chunks: v.array(
      v.object({
        text: v.string(),
        metadata: v.record(v.string(), v.any()),
        embedding: v.array(v.number()),
      }),
    ),
    namespace: v.string(),
    title: v.optional(v.string()),
    filterValues: v.optional(
      v.array(
        v.union(
          v.object({
            name: v.literal("simpleString"),
            value: v.string(),
          }),
          v.object({
            name: v.literal("arrayOfStrings"),
            value: v.array(v.string()),
          }),
          v.object({
            name: v.literal("customObject"),
            value: v.record(v.string(), v.any()),
          }),
        ),
      ),
    ),
    importance: v.optional(v.number()),
    contentHash: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    return rag.add(ctx, args);
  },
});

const search = app.action({
  args: {
    embedding: v.array(v.number()),
    namespace: v.string(),
    limit: v.optional(v.number()),
    chunkContext: v.optional(
      v.object({
        before: v.number(),
        after: v.number(),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const { results, entries, text, usage } = await rag.search(ctx, {
      query: args.embedding,
      namespace: args.namespace,
      limit: args.limit ?? 10,
      chunkContext: args.chunkContext ?? { before: 0, after: 0 },
    });

    return {
      results,
      text,
      entries,
      usage,
    };
  },
});

const mockModel = new MockLanguageModelV4({
  doGenerate: {
    content: [{ type: "text" as const, text: "mock answer" }],
    finishReason: { unified: "stop" as const, raw: "stop" },
    usage: {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
    warnings: [],
  },
});

const generate = app.action({
  args: {
    embedding: v.array(v.number()),
    namespace: v.string(),
    prompt: v.string(),
    instructions: v.optional(v.string()),
    system: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { text } = await rag.generateText(ctx, {
      search: {
        namespace: args.namespace,
        query: args.embedding,
        searchType: "vector",
      },
      prompt: args.prompt,
      model: mockModel,
      ...(args.instructions ? { instructions: args.instructions } : {}),
      ...(args.system ? { system: args.system } : {}),
    });
    return text;
  },
});

const seedLargeEntry = app.action({
  args: { count: v.number() },
  handler: async (ctx, { count }) => {
    function* chunks() {
      for (let i = 0; i < count; i++) {
        yield {
          text: `Chunk ${i}`,
          metadata: { index: i },
          embedding: dummyEmbeddings("A"),
        };
      }
    }
    return rag.add(ctx, { namespace: "large-source", chunks: chunks() });
  },
});

async function copyStoredEntry(
  ctx: Pick<GenericActionCtx<GenericDataModel>, "runQuery" | "runMutation">,
  { entryId, namespace }: { entryId: EntryId; namespace: string },
) {
  let pagesRead = 0;
  async function* storedChunks() {
    let cursor: string | null = null;
    while (true) {
      const result = await rag.listChunks(ctx, {
        entryId,
        paginationOpts: { numItems: 50, cursor },
        includeEmbeddings: true,
      });
      pagesRead++;
      yield* result.page;
      if (result.isDone) break;
      cursor = result.continueCursor;
    }
  }
  const result = await rag.add(ctx, { namespace, chunks: storedChunks() });
  return { ...result, pagesRead };
}

const copyEntryArgs = { entryId: vEntryId, namespace: v.string() };
const copyEntryAction = app.action({
  args: copyEntryArgs,
  handler: copyStoredEntry,
});
const copyEntryMutation = app.mutation({
  args: copyEntryArgs,
  handler: copyStoredEntry,
});

const simpleChunkerAction = rag.defineChunkerAction(async () => ({
  chunks: [
    {
      text: "Async chunk",
      embedding: dummyEmbeddings("Async chunk"),
    },
  ],
}));

const addWithMutationCount = app.action({
  args: {
    namespace: v.string(),
    key: v.string(),
    text: v.string(),
  },
  handler: async (ctx, args) => {
    let runMutationCount = 0;
    const countedCtx: Pick<
      GenericActionCtx<GenericDataModel>,
      "runMutation"
    > = {
      runMutation: (...mutationArgs) => {
        runMutationCount++;
        return ctx.runMutation(...mutationArgs);
      },
    };
    const result = await rag.add(countedCtx, {
      namespace: args.namespace,
      key: args.key,
      chunks: [
        {
          text: args.text,
          metadata: {},
          embedding: dummyEmbeddings(args.text),
        },
      ],
    });
    return { ...result, runMutationCount };
  },
});

const addAsyncWithMutationCount = app.action({
  args: {
    namespace: v.string(),
    key: v.string(),
  },
  handler: async (ctx, args) => {
    let runMutationCount = 0;
    const countedCtx: Pick<
      GenericActionCtx<GenericDataModel>,
      "runMutation"
    > = {
      runMutation: (...mutationArgs) => {
        runMutationCount++;
        return ctx.runMutation(...mutationArgs);
      },
    };
    const result = await rag.addAsync(countedCtx, {
      namespace: args.namespace,
      key: args.key,
      chunkerAction: internal.fns.simpleChunkerAction,
    });
    return { ...result, runMutationCount };
  },
});

const { api, internal, createTest } = app.defineModules({
  fns: {
    findEntryByContentHash,
    add,
    search,
    generate,
    seedLargeEntry,
    copyEntryAction,
    copyEntryMutation,
    simpleChunkerAction,
    addWithMutationCount,
    addAsyncWithMutationCount,
  },
});

function dummyEmbeddings(text: string) {
  return Array.from({ length: 1536 }, (_, i) =>
    i === 0 ? text.charCodeAt(0) / 256 : 0.1,
  );
}

describe("RAG thick client", () => {
  test("large paginated copies require an action to stay within transaction limits", async () => {
    const t = createTest({ transactionLimits: true });
    // The embedding coordinates alone exceed the default 16 MiB transaction
    // budget. Use enough chunks for multiple read pages and insertion batches,
    // including a partial final page/batch.
    const count = 1501;
    expect(count * 1536 * 8).toBeGreaterThan(16 * 1024 * 1024);
    const source = await t.action(api.fns.seedLargeEntry, { count });
    expect(source.status).toBe("ready");
    expect(source.usage).toEqual({ tokens: 0 });

    await expect(
      t.mutation(api.fns.copyEntryMutation, {
        entryId: source.entryId,
        namespace: "mutation-copy",
      }),
    ).rejects.toThrow(/Read too much data in a single function execution/);

    const copied = await t.action(api.fns.copyEntryAction, {
      entryId: source.entryId,
      namespace: "action-copy",
    });
    expect(copied.status).toBe("ready");
    expect(copied.usage).toEqual({ tokens: 0 });
    expect(copied.pagesRead).toBe(Math.ceil(count / 50));

    let cursor: string | null = null;
    let chunksRead = 0;
    const original = dummyEmbeddings("A");
    const magnitude = Math.sqrt(
      original.reduce((sum, value) => sum + value ** 2, 0),
    );
    while (true) {
      const result: Awaited<ReturnType<typeof rag.listChunks>> = await t.query(
        app.components.rag.chunks.list,
        {
          entryId: copied.entryId,
          order: "asc",
          paginationOpts: { numItems: 50, cursor },
          includeEmbeddings: true,
        },
      );
      for (const chunk of result.page) {
        expect(chunk.order).toBe(chunksRead);
        expect(chunk.text).toBe(`Chunk ${chunksRead}`);
        expect(chunk.metadata).toEqual({ index: chunksRead });
        expect(chunk.state).toBe("ready");
        expect(chunk.embedding).toHaveLength(1536);
        expect(chunk.embedding![0]).toBeCloseTo(original[0] / magnitude);
        expect(chunk.embedding![1535]).toBeCloseTo(original[1535] / magnitude);
        chunksRead++;
      }
      if (result.isDone) break;
      cursor = result.continueCursor;
    }
    expect(chunksRead).toBe(count);
  }, 30_000);

  test("should add a entry and be able to list it", async () => {
    const t = createTest();
    const { entryId, status, usage } = await t.mutation(api.fns.add, {
      key: "test",
      chunks: [
        { text: "A", metadata: {}, embedding: dummyEmbeddings("A") },
        { text: "B", metadata: {}, embedding: dummyEmbeddings("B") },
        { text: "C", metadata: {}, embedding: dummyEmbeddings("C") },
      ],
      namespace: "test",
    });
    expect(entryId).toBeDefined();
    expect(status).toBe("ready");
    expect(usage).toEqual({ tokens: 0 });
    await t.run(async (ctx) => {
      const { isDone, page } = await rag.listChunks(ctx, {
        entryId,
        paginationOpts: { numItems: 10, cursor: null },
      });
      expect(page.length).toBe(3);
      expect(isDone).toBe(true);
      expect(page[0].order).toBe(0);
      expect(page[1].order).toBe(1);
      expect(page[2].order).toBe(2);
    });
  });

  test("should work from a test function", async () => {
    const t = createTest();
    await t.mutation(api.fns.add, {
      key: "test",
      chunks: [
        { text: "A", metadata: {}, embedding: dummyEmbeddings("A") },
        { text: "B", metadata: {}, embedding: dummyEmbeddings("B") },
        { text: "C", metadata: {}, embedding: dummyEmbeddings("C") },
      ],
      namespace: "test",
    });
    // expect(result).toBe(1);
  });

  test("reuses listed embeddings for search and copying without embedding calls", async () => {
    const t = createTest();
    const { entryId } = await t.mutation(api.fns.add, {
      key: "template",
      namespace: "templates",
      importance: 0.25,
      chunks: [
        {
          text: "A",
          metadata: { source: "template" },
          embedding: dummyEmbeddings("A"),
        },
        { text: "B", metadata: {}, embedding: dummyEmbeddings("B") },
      ],
    });
    const { page } = await t.run((ctx) =>
      rag.listChunks(ctx, {
        entryId,
        paginationOpts: { numItems: 10, cursor: null },
        includeEmbeddings: true,
      }),
    );
    const chunks = page.map((chunk) => {
      expect(chunk.embedding).toHaveLength(1536);
      return {
        text: chunk.text,
        metadata: chunk.metadata ?? {},
        embedding: chunk.embedding!,
      };
    });
    const originalSearch = await t.action(api.fns.search, {
      namespace: "templates",
      embedding: dummyEmbeddings("A"),
    });
    const reusedSearch = await t.action(api.fns.search, {
      namespace: "templates",
      embedding: chunks[0].embedding,
    });
    expect(reusedSearch.usage).toEqual({ tokens: 0 });
    expect(reusedSearch.results.map((result) => result.order)).toEqual(
      originalSearch.results.map((result) => result.order),
    );
    reusedSearch.results.forEach((result, i) => {
      expect(result.score).toBeCloseTo(originalSearch.results[i].score);
    });
    const copied = await t.mutation(api.fns.add, {
      key: "copy",
      namespace: "user",
      importance: 0.75,
      chunks,
    });
    expect(copied.status).toBe("ready");
    expect(copied.usage).toEqual({ tokens: 0 });
    const copiedSearch = await t.action(api.fns.search, {
      namespace: "user",
      embedding: dummyEmbeddings("A"),
    });
    expect(copiedSearch.results[0].entryId).toBe(copied.entryId);
    expect(copiedSearch.results[0].score).toBeCloseTo(0.75);
    const copiedChunks = await t.run((ctx) =>
      rag.listChunks(ctx, {
        entryId: copied.entryId,
        paginationOpts: { numItems: 10, cursor: null },
      }),
    );
    expect(
      copiedChunks.page.map(({ text, metadata }) => ({ text, metadata })),
    ).toEqual(chunks.map(({ text, metadata }) => ({ text, metadata })));
  });

  test("should be able to re-add an entry with the same key", async () => {
    const t = createTest();
    const { entryId, status, usage } = await t.mutation(api.fns.add, {
      key: "test",
      chunks: [{ text: "A", metadata: {}, embedding: dummyEmbeddings("A") }],
      namespace: "test",
    });
    expect(entryId).toBeDefined();
    expect(status).toBe("ready");
    expect(usage).toEqual({ tokens: 0 });
    const {
      entryId: entryId2,
      status: status2,
      usage: usage2,
    } = await t.mutation(api.fns.add, {
      key: "test",
      chunks: [{ text: "A", metadata: {}, embedding: dummyEmbeddings("A") }],
      namespace: "test",
    });
    expect(entryId2).toBeDefined();
    expect(status2).toBe("ready");
    expect(usage2).toEqual({ tokens: 0 });
    const { page } = await t.query(app.components.rag.chunks.list, {
      entryId: entryId2,
      paginationOpts: { numItems: 10, cursor: null },
      order: "asc",
    });
    expect(page.length).toBe(1);
    expect(page[0].order).toBe(0);
    expect(page[0].text).toBe("A");
    expect(page[0].state).toBe("ready");
  });

  describe("text formatting validation", () => {
    test("should format single entry with sequential chunks correctly", async () => {
      const t = createTest();

      // Add entry with sequential chunks
      await t.mutation(api.fns.add, {
        key: "sequential-test",
        chunks: [
          {
            text: "Chunk 1 content",
            metadata: {},
            embedding: dummyEmbeddings("Chunk 1 content"),
          },
          {
            text: "Chunk 2 content",
            metadata: {},
            embedding: dummyEmbeddings("Chunk 2 content"),
          },
          {
            text: "Chunk 3 content",
            metadata: {},
            embedding: dummyEmbeddings("Chunk 3 content"),
          },
        ],
        namespace: "format-test",
        title: "Test Document",
      });

      // Search and verify text format
      const { text, entries, usage } = await t.action(api.fns.search, {
        embedding: dummyEmbeddings("content"),
        namespace: "format-test",
        limit: 10,
      });

      // Should match README format: "## Title:\n{entry.text}"
      expect(text).toContain("## Test Document:");
      expect(entries).toHaveLength(1);
      expect(entries[0].text).toBe(
        "Chunk 1 content\nChunk 2 content\nChunk 3 content",
      );

      // Overall text should be: "## Test Document:\nChunk 1 content\nChunk 2 content\nChunk 3 content"
      expect(text).toBe(
        "## Test Document:\n\nChunk 1 content\nChunk 2 content\nChunk 3 content",
      );
      expect(usage).toEqual({ tokens: 0 });
    });

    test("should format single entry without title correctly", async () => {
      const t = createTest();

      // Add entry without title
      await t.mutation(api.fns.add, {
        key: "no-title-test",
        chunks: [
          {
            text: "Content without title",
            metadata: {},
            embedding: dummyEmbeddings("Content without title"),
          },
        ],
        namespace: "format-test-notitle",
      });

      const { text, entries, usage } = await t.action(api.fns.search, {
        embedding: dummyEmbeddings("content"),
        namespace: "format-test-notitle",
        limit: 10,
      });

      // Should not have "## " prefix since no title
      expect(text).not.toContain("## ");
      expect(entries).toHaveLength(1);
      expect(entries[0].text).toBe("Content without title");
      expect(text).toBe("Content without title");
      expect(usage).toEqual({ tokens: 0 });
    });

    test("should format non-sequential chunks with ellipsis separator", async () => {
      const t = createTest();

      // Add multiple entries to create potential non-sequential results
      await t.mutation(api.fns.add, {
        key: "doc1",
        chunks: [
          {
            text: "Chunk 1 content",
            metadata: {},
            embedding: dummyEmbeddings("Chunk 1 content"),
          },
          {
            text: "Chunk 2 content",
            metadata: {},
            embedding: dummyEmbeddings("Chunk 2 content"),
          },
          {
            text: "Important chunk",
            metadata: {},
            embedding: dummyEmbeddings("A important chunk"),
          },
          {
            text: "Chunk 4 content",
            metadata: {},
            embedding: dummyEmbeddings("Chunk 4 content"),
          },
          {
            text: "Another important chunk",
            metadata: {},
            // embedding hack uses first char to determine order
            embedding: dummyEmbeddings("B important chunk"),
          },
        ],
        namespace: "ellipsis-test",
        title: "Document with gaps",
      });

      // Search with chunk context to potentially get non-sequential results
      const { text, entries } = await t.action(api.fns.search, {
        embedding: dummyEmbeddings("A important chunk"),
        namespace: "ellipsis-test",
        limit: 2,
        chunkContext: { before: 0, after: 0 }, // Just the matching chunks
      });

      expect(entries).toHaveLength(1);

      // If we get non-sequential chunks, they should be separated by "\n...\n"
      // The exact behavior depends on the search results, but we can at least verify structure
      expect(entries[0].text).toContain("Important chunk");
      expect(entries[0].text).toContain("Another important chunk");

      // The text might contain ellipsis if chunks are non-sequential
      expect(text).toMatch(/\n\.\.\.\n/);
    });

    test("should format multiple entries with separators", async () => {
      const t = createTest();

      // Add two separate entries
      await t.mutation(api.fns.add, {
        key: "first-doc",
        chunks: [
          {
            text: "First document content",
            metadata: {},
            embedding: dummyEmbeddings("First document content"),
          },
        ],
        namespace: "multi-entry-test",
        title: "First Document",
      });

      await t.mutation(api.fns.add, {
        key: "second-doc",
        chunks: [
          {
            text: "Second document content",
            metadata: {},
            embedding: dummyEmbeddings("Second document content"),
          },
        ],
        namespace: "multi-entry-test",
        title: "Second Document",
      });

      const { text, entries } = await t.action(api.fns.search, {
        embedding: dummyEmbeddings("document"),
        namespace: "multi-entry-test",
        limit: 10,
      });

      // Should have entries separated by "\n---\n" as per README
      expect(text).toContain("---");
      expect(text).toMatch(/## .+:\n\n.+\n\n---\n\n## .+:\n\n.+/);

      // Should have both titles prefixed with "## "
      expect(text).toContain("## First Document:");
      expect(text).toContain("## Second Document:");

      expect(entries).toHaveLength(2);
    });

    test("should format mixed entries (with and without titles)", async () => {
      const t = createTest();

      // Add entry with title
      await t.mutation(api.fns.add, {
        key: "titled-doc",
        chunks: [
          {
            text: "Content with title",
            metadata: {},
            embedding: dummyEmbeddings("Content with title"),
          },
        ],
        namespace: "mixed-test",
        title: "Titled Document",
      });

      // Add entry without title
      await t.mutation(api.fns.add, {
        key: "untitled-doc",
        chunks: [
          {
            text: "Content without title",
            metadata: {},
            embedding: dummyEmbeddings("Content without title"),
          },
        ],
        namespace: "mixed-test",
      });

      const { text, entries } = await t.action(api.fns.search, {
        embedding: dummyEmbeddings("content"),
        namespace: "mixed-test",
        limit: 10,
      });

      // Should properly handle mixed formatting
      expect(text).toContain("---"); // Entries should be separated
      expect(text).toContain("## Titled Document:"); // Titled entry should have prefix

      // One entry should have title format, one should not
      const parts = text.split("\n---\n");
      expect(parts).toHaveLength(2);

      const hasTitle = parts.some((part) => part.startsWith("## "));
      const hasNoTitle = parts.some((part) => !part.startsWith("## "));
      expect(hasTitle).toBe(true);
      expect(hasNoTitle).toBe(true);

      expect(entries).toHaveLength(2);
    });

    test("should match exact README format specification", async () => {
      const t = createTest();

      // Create the exact scenario from README example
      await t.mutation(api.fns.add, {
        key: "title1-doc",
        chunks: [
          {
            text: "Chunk 1 contents",
            metadata: {},
            embedding: dummyEmbeddings("Chunk 1 contents"),
          },
          {
            text: "Chunk 2 contents",
            metadata: {},
            embedding: dummyEmbeddings("Chunk 2 contents"),
          },
        ],
        namespace: "readme-format-test",
        title: "Title 1",
      });

      await t.mutation(api.fns.add, {
        key: "title2-doc",
        chunks: [
          {
            text: "Chunk 3 contents",
            metadata: {},
            embedding: dummyEmbeddings("Chunk 3 contents"),
          },
          {
            text: "Chunk 4 contents",
            metadata: {},
            embedding: dummyEmbeddings("Chunk 4 contents"),
          },
        ],
        namespace: "readme-format-test",
        title: "Title 2",
      });

      const { text, entries } = await t.action(api.fns.search, {
        embedding: dummyEmbeddings("contents"),
        namespace: "readme-format-test",
        limit: 10,
      });

      // Verify basic structure matches README
      expect(text).toContain("## Title 1:");
      expect(text).toContain("## Title 2:");
      expect(text).toContain("---");

      // Should have proper entry separation
      const parts = text.split("\n\n---\n\n");
      expect(parts).toHaveLength(2);

      // Each part should start with "## Title X:"
      parts.forEach((part) => {
        expect(part).toMatch(/^## Title \d+:/);
      });

      expect(entries).toHaveLength(2);

      // Individual entry texts should follow the pattern
      expect(text).toBe(
        `## Title 1:

Chunk 1 contents
Chunk 2 contents

---

## Title 2:

Chunk 3 contents
Chunk 4 contents`,
      );
    });
  });

  describe("generateText", () => {
    async function generateAndGetInstructions(
      args: { instructions?: string; system?: string } = {},
    ) {
      const t = createTest();
      await t.mutation(api.fns.add, {
        key: "generate-test",
        chunks: [
          {
            text: "Chunk 1 contents",
            metadata: {},
            embedding: dummyEmbeddings("Chunk 1 contents"),
          },
        ],
        namespace: "generate-test",
      });
      mockModel.doGenerateCalls.length = 0;
      const text = await t.action(api.fns.generate, {
        embedding: dummyEmbeddings("contents"),
        namespace: "generate-test",
        prompt: "What is in chunk 1?",
        ...args,
      });
      expect(text).toBe("mock answer");
      expect(mockModel.doGenerateCalls).toHaveLength(1);
      const { prompt } = mockModel.doGenerateCalls[0];
      // The last message is the prompt plus the retrieved context.
      expect(JSON.stringify(prompt.at(-1))).toContain("Chunk 1 contents");
      const systemMessages = prompt.filter((m) => m.role === "system");
      expect(systemMessages).toHaveLength(1);
      return systemMessages[0].content;
    }

    test("uses default instructions when none are provided", async () => {
      expect(await generateAndGetInstructions()).toContain(
        "You use the context provided only to produce a response.",
      );
    });

    test("respects caller-provided instructions", async () => {
      expect(
        await generateAndGetInstructions({ instructions: "Answer in French." }),
      ).toBe("Answer in French.");
    });

    test("respects the deprecated `system` option", async () => {
      expect(
        await generateAndGetInstructions({ system: "Answer in German." }),
      ).toBe("Answer in German.");
    });
  });

  describe("atomic namespace resolution in add and addAsync", () => {
    test("add with namespace name runs in a single component mutation", async () => {
      const t = createTest();

      const first = await t.action(api.fns.addWithMutationCount, {
        namespace: "single-mutation-ns",
        key: "doc-1",
        text: "Hello atomic namespace",
      });
      expect(first.created).toBe(true);
      expect(first.status).toBe("ready");
      expect(first.runMutationCount).toBe(1);

      const searchResult = await t.action(api.fns.search, {
        embedding: dummyEmbeddings("Hello atomic namespace"),
        namespace: "single-mutation-ns",
        limit: 5,
      });
      expect(searchResult.entries).toHaveLength(1);
      expect(searchResult.entries[0].entryId).toBe(first.entryId);
    });

    test("addAsync with namespace name runs in a single component mutation", async () => {
      const t = createTest();

      const result = await t.action(api.fns.addAsyncWithMutationCount, {
        namespace: "single-mutation-async-ns",
        key: "async-doc-1",
      });
      expect(result.status).toBe("pending");
      expect(result.runMutationCount).toBe(1);
    });
  });
});
