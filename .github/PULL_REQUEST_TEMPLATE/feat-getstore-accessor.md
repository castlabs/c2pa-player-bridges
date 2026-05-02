# feat: expose getStore() accessor on C2paManifestHelper

## Summary

Adds a public `getStore()` method to `C2paManifestHelper` so external
consumers can render the underlying `ManifestStore` shape
(`validation_results`, `identity_validations`, etc.) without
monkey-patching.

Use case: a React UI consuming this bridge needs the raw store to
render validation success/failure entries, identity-assertion
panels, and other fields that aren't surfaced via the existing
helper API. Today, callers cast through `(helper as any).store` —
not great. The accessor is one line and zero behavioural change.

## Diff

```diff
+    /**
+     * Returns the underlying c2pa-web ManifestStore for consumers that
+     * need the raw store shape (e.g. external React UIs rendering the
+     * full validation_results / identity_validations).
+     */
+    getStore (): ManifestStore {
+        return this.store
+    }
```

## Notes

- Standalone, single-commit PR.
- I noticed PR #4 (v0.2.0) is already in flight and addresses the
  strict-null `?.` fixups in `manifests` map indexing and the
  `getTamperedWithIntervals()` red-bar fix — overlap I had also
  spotted independently, so I'm not duplicating those here.
- Happy to fold this into PR #4 if preferred.
