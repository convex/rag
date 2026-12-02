---
"@convex-dev/rag": patch
---

Resolve or create namespaces atomically inside `entries.add` and
`entries.addAsync` when called with a namespace name, avoiding two sequential
mutations from an action that could trigger intermittent `"Namespace not found"`
errors on local backends. (#134)
