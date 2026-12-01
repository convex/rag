import {
  vResultValidator,
  vWorkIdValidator,
  Workpool,
} from "@convex-dev/workpool";
import { assert, omit } from "convex-helpers";
import { mergedStream, stream } from "convex-helpers/server/stream";
import { doc } from "convex-helpers/validators";
import {
  createFunctionHandle,
  paginationOptsValidator,
  PaginationResult,
} from "convex/server";
import { v, type ObjectType } from "convex/values";
import type { ChunkerAction, OnComplete } from "../shared.js";
import {
  statuses,
  vActiveStatus,
  vCreateChunkArgs,
  vEntry,
  vPaginationResult,
  vStatus,
  type Entry,
} from "../shared.js";
import { api, components, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  action,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type ActionCtx,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server.js";
import { deleteChunksPageHandler, insertChunks } from "./chunks.js";
import {
  getCompatibleNamespaceHandler,
  getOrCreateNamespaceHandler,
  getPreviousEntry,
  publicEntry,
  publicNamespace,
  vNamespaceLookupArgs,
} from "./helpers.js";
import schema, { type StatusWithOnComplete } from "./schema.js";

const workpool = new Workpool(components.workpool, {
  retryActionsByDefault: true,
  defaultRetryBehavior: {
    maxAttempts: 3,
    initialBackoffMs: 1000,
    base: 2,
  },
  maxParallelism: 10,
});

async function resolveNamespaceForAdd(
  ctx: MutationCtx,
  namespaceId: Id<"namespaces"> | undefined,
  namespaceArgs: ObjectType<typeof vNamespaceLookupArgs> | undefined,
): Promise<{ namespaceId: Id<"namespaces">; namespace: Doc<"namespaces"> }> {
  if (namespaceId !== undefined) {
    assert(
      namespaceArgs === undefined,
      "Cannot specify both entry.namespaceId and namespace",
    );
    const namespace = await ctx.db.get("namespaces", namespaceId);
    assert(namespace, `Namespace ${namespaceId} not found`);
    return { namespaceId, namespace };
  }
  assert(
    namespaceArgs !== undefined,
    "Either entry.namespaceId or namespace must be provided",
  );
  const { namespaceId: resolvedId } = await getOrCreateNamespaceHandler(ctx, {
    ...namespaceArgs,
    status: "ready",
  });
  const namespace = await ctx.db.get("namespaces", resolvedId);
  assert(namespace, `Namespace ${resolvedId} not found`);
  return { namespaceId: resolvedId, namespace };
}

export const addAsync = mutation({
  args: {
    entry: v.object({
      ...omit(schema.tables.entries.validator.fields, [
        "version",
        "status",
        "namespaceId",
      ]),
      namespaceId: v.optional(v.id("namespaces")),
    }),
    namespace: v.optional(v.object(vNamespaceLookupArgs)),
    onComplete: v.optional(v.string()),
    chunker: v.string(),
  },
  returns: v.object({
    entryId: v.id("entries"),
    status: vActiveStatus,
    created: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const { namespaceId, namespace } = await resolveNamespaceForAdd(
      ctx,
      args.entry.namespaceId,
      args.namespace,
    );
    const { key } = args.entry;
    const entryWithNamespace = { ...args.entry, namespaceId };
    // iterate through the latest versions of the entry
    const existing = await findExistingEntry(ctx, namespaceId, key);
    if (
      existing?.status.kind === "ready" &&
      entryIsSame(existing, entryWithNamespace)
    ) {
      return {
        entryId: existing._id,
        status: existing.status.kind,
        created: false,
      };
    }
    const version = existing ? existing.version + 1 : 0;
    const status: StatusWithOnComplete = {
      kind: "pending",
      onComplete: args.onComplete,
    };
    const entryId = await ctx.db.insert("entries", {
      ...entryWithNamespace,
      version,
      status,
    });
    const chunkerAction = args.chunker as unknown as ChunkerAction;
    // TODO: Cancel any existing chunker actions for this entry?
    await workpool.enqueueAction(
      ctx,
      chunkerAction,
      {
        namespace: publicNamespace(namespace),
        entry: publicEntry({
          ...entryWithNamespace,
          _id: entryId,
          status: status,
        }),
        insertChunks: await createFunctionHandle(api.chunks.insert),
      },
      {
        name: workpoolName(namespace.namespace, args.entry.key, entryId),
        onComplete: internal.entries.addAsyncOnComplete,
        context: entryId,
      },
    );
    return { entryId, status: status.kind, created: true };
  },
});

function workpoolName(
  namespace: string,
  key: string | undefined,
  entryId: Id<"entries">,
) {
  return `rag-async-${namespace}-${key ? key + "-" + entryId : entryId}`;
}

export const addAsyncOnComplete = internalMutation({
  args: {
    workId: vWorkIdValidator,
    context: v.id("entries"),
    result: vResultValidator,
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const entryId = args.context;
    const entry = await ctx.db.get("entries", args.context);
    if (!entry) {
      console.error(
        `Entry ${args.context} not found when trying to complete chunker for async add`,
      );
      return;
    }
    if (args.result.kind === "success") {
      await promoteToReadyHandler(ctx, { entryId });
    } else {
      // await deleteAsyncHandler(ctx, { entryId, startOrder: 0 });
      const namespace = await ctx.db.get("namespaces", entry.namespaceId);
      assert(namespace, `Namespace ${entry.namespaceId} not found`);
      if (entry.status.kind === "pending" && entry.status.onComplete) {
        await runOnComplete(
          ctx,
          entry.status.onComplete,
          namespace,
          entry,
          null,
          args.result.kind === "canceled" ? "Canceled" : args.result.error,
        );
      }
    }
  },
});

type AddEntryArgs = Pick<
  Doc<"entries">,
  "key" | "contentHash" | "importance" | "filterValues"
>;

async function findExistingEntry(
  ctx: MutationCtx,
  namespaceId: Id<"namespaces">,
  key: string | undefined,
) {
  if (!key) {
    return null;
  }
  const existing = await mergedStream(
    statuses.map((status) =>
      stream(ctx.db, schema)
        .query("entries")
        .withIndex("namespaceId_status_key_version", (q) =>
          q
            .eq("namespaceId", namespaceId)
            .eq("status.kind", status)
            .eq("key", key),
        )
        .order("desc"),
    ),
    ["version"],
  ).first();
  return existing;
}

export const add = mutation({
  args: {
    entry: v.object({
      ...omit(schema.tables.entries.validator.fields, [
        "version",
        "status",
        "namespaceId",
      ]),
      namespaceId: v.optional(v.id("namespaces")),
    }),
    namespace: v.optional(v.object(vNamespaceLookupArgs)),
    onComplete: v.optional(v.string()),
    // If we can commit all chunks at the same time, the status is "ready"
    allChunks: v.optional(v.array(vCreateChunkArgs)),
  },
  returns: v.object({
    entryId: v.id("entries"),
    status: vStatus,
    created: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const { namespaceId } = await resolveNamespaceForAdd(
      ctx,
      args.entry.namespaceId,
      args.namespace,
    );
    const { key } = args.entry;
    const entryWithNamespace = { ...args.entry, namespaceId };
    // iterate through the latest versions of the entry
    const existing = await findExistingEntry(ctx, namespaceId, key);
    if (
      existing?.status.kind === "ready" &&
      entryIsSame(existing, entryWithNamespace)
    ) {
      return {
        entryId: existing._id,
        status: existing.status.kind,
        created: false,
      };
    }
    const version = existing ? existing.version + 1 : 0;
    const entryId = await ctx.db.insert("entries", {
      ...entryWithNamespace,
      version,
      status: { kind: "pending", onComplete: args.onComplete },
    });
    if (args.allChunks) {
      const { status } = await insertChunks(ctx, {
        entryId,
        startOrder: 0,
        chunks: args.allChunks,
      });
      if (status === "ready") {
        await promoteToReadyHandler(ctx, { entryId });
      }
      return {
        entryId,
        status,
        created: true,
      };
    }
    return {
      entryId,
      status: "pending" as const,
      created: true,
    };
  },
});

async function runOnComplete(
  ctx: MutationCtx,
  onComplete: string,
  namespace: Doc<"namespaces">,
  entry: Doc<"entries">,
  replacedEntry: Doc<"entries"> | null,
  error?: string,
) {
  await ctx.runMutation(onComplete as unknown as OnComplete, {
    namespace: publicNamespace(namespace),
    entry: publicEntry(entry),
    replacedEntry: replacedEntry ? publicEntry(replacedEntry) : undefined,
    error,
  });
}

function entryIsSame(existing: Doc<"entries">, newEntry: AddEntryArgs) {
  if (!existing.contentHash || !newEntry.contentHash) {
    return false;
  }
  if (existing.contentHash !== newEntry.contentHash) {
    return false;
  }
  if (existing.importance !== newEntry.importance) {
    return false;
  }
  if (newEntry.filterValues.length !== existing.filterValues.length) {
    return false;
  }
  if (
    !existing.filterValues.every((filter) =>
      newEntry.filterValues.some(
        (f) => f.name === filter.name && f.value === filter.value,
      ),
    )
  ) {
    return false;
  }
  return true;
}

/**
 * Lists entries in order of their most recent change
 */
export const list = query({
  args: {
    namespaceId: v.optional(v.id("namespaces")),
    order: v.optional(v.union(v.literal("desc"), v.literal("asc"))),
    status: vStatus,
    paginationOpts: paginationOptsValidator,
  },
  returns: vPaginationResult(vEntry),
  handler: async (ctx, args): Promise<PaginationResult<Entry>> => {
    const { namespaceId } = args;
    const results = await stream(ctx.db, schema)
      .query("entries")
      .withIndex("status_namespaceId", (q) =>
        namespaceId
          ? q.eq("status.kind", args.status).eq("namespaceId", namespaceId)
          : q.eq("status.kind", args.status),
      )
      .order(args.order ?? "asc")
      .paginate(args.paginationOpts);
    return {
      ...results,
      page: results.page.map(publicEntry),
    };
  },
});

/**
 * Gets a entry by its id.
 */
export const get = query({
  args: { entryId: v.id("entries") },
  returns: v.union(vEntry, v.null()),
  handler: async (ctx, args) => {
    const entry = await ctx.db.get("entries", args.entryId);
    if (!entry) {
      return null;
    }
    return publicEntry(entry);
  },
});

/**
 * Finds a entry by its key and content hash.
 */
export const findByContentHash = query({
  args: {
    ...vNamespaceLookupArgs,
    key: v.string(),
    contentHash: v.string(),
  },
  returns: v.union(vEntry, v.null()),
  handler: async (ctx, args) => {
    const namespace = await getCompatibleNamespaceHandler(ctx, args);
    if (!namespace) {
      return null;
    }
    let attempts = 0;
    for await (const entry of mergedStream(
      statuses.map((status) =>
        stream(ctx.db, schema)
          .query("entries")
          .withIndex("namespaceId_status_key_version", (q) =>
            q
              .eq("namespaceId", namespace._id)
              .eq("status.kind", status)
              .eq("key", args.key),
          )
          .order("desc"),
      ),
      ["version"],
    )) {
      attempts++;
      if (attempts > 20) {
        console.debug(
          `Giving up after checking ${attempts} entries for ${args.key} content hash ${args.contentHash}, returning null`,
        );
        return null;
      }
      if (
        entryIsSame(entry, {
          key: args.key,
          contentHash: args.contentHash,
          filterValues: entry.filterValues,
          importance: entry.importance,
        })
      ) {
        return publicEntry(entry);
      }
    }
    return null;
  },
});

/**
 * Promotes a entry to ready, replacing any existing ready entry by key.
 * It will also call the associated onComplete function if it was pending.
 * Note: this will not replace the chunks automatically, so you should first
 * call `replaceChunksPage` on all its chunks.
 * Edge case: if the entry has already been replaced, it will return the
 * same entry (replacedEntry.entryId === args.entryId).
 */
export const promoteToReady = mutation({
  args: v.object({
    entryId: v.id("entries"),
  }),
  returns: v.object({
    replacedEntry: v.union(vEntry, v.null()),
  }),
  handler: promoteToReadyHandler,
});

async function promoteToReadyHandler(
  ctx: MutationCtx,
  args: { entryId: Id<"entries"> },
) {
  const entry = await ctx.db.get("entries", args.entryId);
  assert(entry, `Entry ${args.entryId} not found`);
  const namespace = await ctx.db.get("namespaces", entry.namespaceId);
  assert(namespace, `Namespace for ${entry.namespaceId} not found`);
  if (entry.status.kind === "ready") {
    console.debug(`Entry ${args.entryId} is already ready, skipping...`);
    return { replacedEntry: null };
  } else if (entry.status.kind === "replaced") {
    console.debug(
      `Entry ${args.entryId} is already replaced, returning the current version...`,
    );
    return { replacedEntry: publicEntry(entry) };
  }
  const previousEntry = await getPreviousEntry(ctx, entry);
  // First mark the previous entry as replaced,
  // so there are never two "ready" entries.
  if (previousEntry) {
    previousEntry.status = { kind: "replaced", replacedAt: Date.now() };
    await ctx.db.replace("entries", previousEntry._id, previousEntry);
  }
  const previousStatus = entry.status;
  entry.status = { kind: "ready" };
  // Only then mark the current entry as ready,
  // so there are never two "ready" entries.
  await ctx.db.replace("entries", args.entryId, entry);
  // Then run the onComplete function where it can observe itself as "ready".
  if (previousStatus.kind === "pending" && previousStatus.onComplete) {
    await runOnComplete(
      ctx,
      previousStatus.onComplete,
      namespace,
      entry,
      previousEntry,
    );
  }
  // Then mark all previous pending entries as replaced,
  // so they can observe the new entry and onComplete side-effects.
  if (entry.key) {
    const previousPendingEntries = await ctx.db
      .query("entries")
      .withIndex("namespaceId_status_key_version", (q) =>
        q
          .eq("namespaceId", entry.namespaceId)
          .eq("status.kind", "pending")
          .eq("key", entry.key)
          .lt("version", entry.version),
      )
      .collect();
    await Promise.all(
      previousPendingEntries.map(async (entry) => {
        const previousStatus = entry.status;
        entry.status = { kind: "replaced", replacedAt: Date.now() };
        await ctx.db.replace("entries", entry._id, entry);
        if (previousStatus.kind === "pending" && previousStatus.onComplete) {
          await runOnComplete(
            ctx,
            previousStatus.onComplete,
            namespace,
            entry,
            null,
          );
        }
      }),
    );
  }
  return {
    replacedEntry: previousEntry ? publicEntry(previousEntry) : null,
  };
}

export const deleteAsync = mutation({
  args: v.object({
    entryId: v.id("entries"),
    startOrder: v.number(),
  }),
  returns: v.null(),
  handler: deleteAsyncHandler,
});

async function deleteAsyncHandler(
  ctx: MutationCtx,
  args: { entryId: Id<"entries">; startOrder: number },
) {
  const { entryId, startOrder } = args;
  const entry = await ctx.db.get("entries", entryId);
  if (!entry) {
    throw new Error(`Entry ${entryId} not found`);
  }
  const status = await deleteChunksPageHandler(ctx, { entryId, startOrder });
  if (status.isDone) {
    await ctx.db.delete("entries", entryId);
  } else {
    await workpool.enqueueMutation(ctx, api.entries.deleteAsync, {
      entryId,
      startOrder: status.nextStartOrder,
    });
  }
}

export const deleteSync = action({
  args: { entryId: v.id("entries") },
  returns: v.null(),
  handler: async (ctx, { entryId }) => deleteEntrySync(ctx, entryId),
});

export async function deleteEntrySync(ctx: ActionCtx, entryId: Id<"entries">) {
  let startOrder = 0;
  while (true) {
    const status = await ctx.runMutation(internal.chunks.deleteChunksPage, {
      entryId,
      startOrder,
    });
    if (status.isDone) {
      await ctx.runMutation(internal.entries._del, { entryId });
      break;
    }
    startOrder = status.nextStartOrder;
  }
}

export const _del = internalMutation({
  args: { entryId: v.id("entries") },
  returns: v.null(),
  handler: async (ctx, args) => {
    await ctx.db.delete("entries", args.entryId);
  },
});

export const deleteByKeyAsync = mutation({
  args: v.object({
    namespaceId: v.id("namespaces"),
    key: v.string(),
    beforeVersion: v.optional(v.number()),
  }),
  returns: v.null(),
  handler: async (ctx, args) => {
    const entries = await getEntriesByKey(ctx, args);
    for await (const entry of entries) {
      await workpool.enqueueMutation(ctx, api.entries.deleteAsync, {
        entryId: entry._id,
        startOrder: 0,
      });
    }
    if (entries.length === 100) {
      await workpool.enqueueMutation(ctx, api.entries.deleteByKeyAsync, {
        namespaceId: args.namespaceId,
        key: args.key,
        beforeVersion: entries[entries.length - 1].version,
      });
    }
  },
});

async function getEntriesByKey(
  ctx: QueryCtx,
  args: { namespaceId: Id<"namespaces">; key: string; beforeVersion?: number },
): Promise<Doc<"entries">[]> {
  return mergedStream(
    statuses.map((status) =>
      stream(ctx.db, schema)
        .query("entries")
        .withIndex("namespaceId_status_key_version", (q) =>
          q
            .eq("namespaceId", args.namespaceId)
            .eq("status.kind", status)
            .eq("key", args.key)
            .lt("version", args.beforeVersion ?? Infinity),
        )
        .order("desc"),
    ),
    ["version"],
  ).take(100);
}

export const getEntriesForNamespaceByKey = internalQuery({
  args: {
    namespaceId: v.id("namespaces"),
    key: v.string(),
    beforeVersion: v.optional(v.number()),
  },
  returns: v.array(doc(schema, "entries")),
  handler: getEntriesByKey,
});

export const deleteByKeySync = action({
  args: {
    namespaceId: v.id("namespaces"),
    key: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    while (true) {
      const entries: Doc<"entries">[] = await ctx.runQuery(
        internal.entries.getEntriesForNamespaceByKey,
        { namespaceId: args.namespaceId, key: args.key },
      );
      for await (const entry of entries) {
        await deleteEntrySync(ctx, entry._id);
      }
      if (entries.length <= 100) {
        break;
      }
    }
  },
});
