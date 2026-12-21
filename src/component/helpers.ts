import { assert } from "convex-helpers";
import { mergedStream, stream } from "convex-helpers/server/stream";
import type { ObjectType, Value } from "convex/values";
import {
  Entry,
  EntryFilter,
  EntryId,
  filterNamesContain,
  statuses,
  type Namespace,
  type NamespaceId,
  type OnCompleteNamespace,
} from "../shared.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import { type MutationCtx, type QueryCtx } from "./_generated/server.js";
import { schema, StatusWithOnComplete, v } from "./schema.js";

export function publicNamespace(namespace: Doc<"namespaces">): Namespace {
  const { _id, _creationTime, status, ...rest } = namespace;
  return {
    namespaceId: _id as unknown as NamespaceId,
    createdAt: _creationTime,
    ...rest,
    status: status.kind,
  };
}

export function publicEntry(entry: {
  _id: Id<"entries">;
  key?: string | undefined;
  importance: number;
  filterValues: EntryFilter[];
  contentHash?: string | undefined;
  title?: string | undefined;
  metadata?: Record<string, Value> | undefined;
  status: StatusWithOnComplete;
}): Entry {
  const { key, importance, filterValues, contentHash, title, metadata } = entry;

  const fields = {
    entryId: entry._id as unknown as EntryId,
    key,
    title,
    metadata,
    importance,
    filterValues,
    contentHash,
  };
  if (entry.status.kind === "replaced") {
    return {
      ...fields,
      status: "replaced" as const,
      replacedAt: entry.status.replacedAt,
    };
  } else {
    return {
      ...fields,
      status: entry.status.kind,
    };
  }
}

export const vNamespaceLookupArgs = {
  namespace: v.string(),
  modelId: v.string(),
  dimension: v.number(),
  filterNames: v.array(v.string()),
};

export async function getCompatibleNamespaceHandler(
  ctx: QueryCtx,
  args: ObjectType<typeof vNamespaceLookupArgs>,
) {
  const iter = ctx.db
    .query("namespaces")
    .withIndex("status_namespace_version", (q) =>
      q.eq("status.kind", "ready").eq("namespace", args.namespace),
    )
    .order("desc");
  for await (const existing of iter) {
    if (namespaceIsCompatible(existing, args)) {
      return existing;
    }
  }
  return null;
}

export function namespaceIsCompatible(
  existing: Doc<"namespaces">,
  args: {
    modelId: string;
    dimension: number;
    filterNames: string[];
  },
) {
  // Check basic compatibility
  if (
    existing.modelId !== args.modelId ||
    existing.dimension !== args.dimension
  ) {
    return false;
  }

  // For filter names, the namespace must support all requested filters
  // but can support additional filters (superset is OK)
  if (!filterNamesContain(existing.filterNames, args.filterNames)) {
    return false;
  }

  return true;
}

async function runOnCompleteNamespace(
  ctx: MutationCtx,
  onComplete: string | undefined,
  namespace: Doc<"namespaces">,
  replacedNamespace: Doc<"namespaces"> | null,
) {
  const onCompleteFn = onComplete as unknown as OnCompleteNamespace;
  if (!onCompleteFn) {
    throw new Error(`On complete function ${onComplete} not found`);
  }
  await ctx.runMutation(onCompleteFn, {
    namespace: publicNamespace(namespace),
    replacedNamespace: replacedNamespace
      ? publicNamespace(replacedNamespace)
      : null,
  });
}

export async function promoteNamespaceToReadyHandler(
  ctx: MutationCtx,
  args: { namespaceId: Id<"namespaces"> },
) {
  const namespace = await ctx.db.get("namespaces", args.namespaceId);
  assert(namespace, `Namespace ${args.namespaceId} not found`);
  if (namespace.status.kind === "ready") {
    console.debug(
      `Namespace ${args.namespaceId} is already ready, not promoting`,
    );
    return { replacedNamespace: null };
  } else if (namespace.status.kind === "replaced") {
    console.debug(
      `Namespace ${args.namespaceId} is already replaced, not promoting and returning itself`,
    );
    return { replacedNamespace: publicNamespace(namespace) };
  }
  const previousNamespace = await ctx.db
    .query("namespaces")
    .withIndex("status_namespace_version", (q) =>
      q.eq("status.kind", "ready").eq("namespace", namespace.namespace),
    )
    .order("desc")
    .unique();
  if (previousNamespace) {
    // First mark the previous namespace as replaced,
    // so there are never two "ready" namespaces.
    previousNamespace.status = { kind: "replaced", replacedAt: Date.now() };
    await ctx.db.replace(
      "namespaces",
      previousNamespace._id,
      previousNamespace,
    );
  }
  // Only then mark the current namespace as ready,
  // so there are never two "ready" namespaces.
  const previousStatus = namespace.status;
  namespace.status = { kind: "ready" };
  await ctx.db.replace("namespaces", args.namespaceId, namespace);
  // Then run the onComplete function where it can observe itself as "ready".
  if (previousStatus.kind === "pending" && previousStatus.onComplete) {
    await runOnCompleteNamespace(
      ctx,
      previousStatus.onComplete,
      namespace,
      previousNamespace,
    );
  }
  const previousPendingNamespaces = await ctx.db
    .query("namespaces")
    .withIndex("status_namespace_version", (q) =>
      q
        .eq("status.kind", "pending")
        .eq("namespace", namespace.namespace)
        .lt("version", namespace.version),
    )
    .collect();
  // Then mark all previous pending namespaces as replaced,
  // so they can observe the new namespace and onComplete side-effects.
  await Promise.all(
    previousPendingNamespaces.map(async (ns) => {
      const prevStatus = ns.status;
      ns.status = { kind: "replaced", replacedAt: Date.now() };
      await ctx.db.replace("namespaces", ns._id, ns);
      if (prevStatus.kind === "pending" && prevStatus.onComplete) {
        await runOnCompleteNamespace(ctx, prevStatus.onComplete, ns, null);
      }
    }),
  );
  return {
    replacedNamespace: previousNamespace
      ? publicNamespace(previousNamespace)
      : null,
  };
}

export async function getOrCreateNamespaceHandler(
  ctx: MutationCtx,
  args: {
    namespace: string;
    status: "pending" | "ready";
    onComplete?: string;
    modelId: string;
    dimension: number;
    filterNames: string[];
  },
) {
  const { status, onComplete, ...rest } = args;
  const iter = mergedStream(
    statuses.map((s) =>
      stream(ctx.db, schema)
        .query("namespaces")
        .withIndex("status_namespace_version", (q) =>
          q.eq("status.kind", s).eq("namespace", args.namespace),
        )
        .order("desc"),
    ),
    ["version"],
  );

  let version: number = 0;
  for await (const existing of iter) {
    if (!version) version = existing.version + 1;
    if (existing.status.kind !== args.status) {
      continue;
    }
    // see if it's compatible
    if (namespaceIsCompatible(existing, args)) {
      return {
        namespaceId: existing._id,
        status: existing.status.kind,
      };
    }
  }
  const namespaceId = await ctx.db.insert("namespaces", {
    status: { kind: "pending", onComplete },
    version,
    ...rest,
  });
  if (status === "ready") {
    await promoteNamespaceToReadyHandler(ctx, { namespaceId });
  }
  return {
    namespaceId,
    status,
  };
}

export async function getPreviousEntry(ctx: QueryCtx, entry: Doc<"entries">) {
  if (!entry.key) {
    return null;
  }
  const previousEntry = await ctx.db
    .query("entries")
    .withIndex("namespaceId_status_key_version", (q) =>
      q
        .eq("namespaceId", entry.namespaceId)
        .eq("status.kind", "ready")
        .eq("key", entry.key),
    )
    .unique();
  if (previousEntry?._id === entry._id) return null;
  return previousEntry;
}
