---
name: assistant-guardrails
description: Use for any assistant, rules engine or on-device model code in the Site Diary app.
---

# Assistant guardrails

- L0 rules run offline on every device. L1 on-device model is optional, behind `CONFIG.features.assistant = "off" | "rules" | "on-device"`, and must fall back to L0 on any error.
- Numbers come from code (`selectors.ts` / `describeStock()`), never from a model. The model only phrases words around values it was given.
- Model output is validated against a schema and the item/location catalogue, shown as a draft/confirm card, and never written without a tap. No autonomous writes.
- L1 loads only through dynamic `import()`; no model code in the initial bundle or the service-worker precache.
- Feature-detect at runtime with `LanguageModel.availability()` and handle `available | downloadable | downloading | unavailable`. Never hardcode browser versions, user-agent strings, VRAM or disk thresholds.
- No cloud AI calls in v1. Kill switch `features.assistant = "off"` hides every entry point.
- Tests mock the four availability states, download progress, timeout, abort, malformed JSON, unknown item/location and quantity mismatch. A manual desktop Chrome run is recorded as evidence with the browser version.
