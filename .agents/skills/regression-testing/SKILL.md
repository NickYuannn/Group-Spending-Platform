---
name: regression-testing
description: Preserve a meaningful failing test for each reproducible defect before fixing it.
---
# Regression testing

**Trigger:** A reproducible defect. **Inputs:** reproduction, expected behavior, existing tests and relevant contract.

1. Search existing coverage. If an existing test captures the defect, retain it; otherwise add the smallest behavioral regression test, including a relevant edge case when useful.
2. Run against the defective behavior and verify it fails for the intended reason, not setup or syntax. Record command and result. Environment failures need diagnostics, not artificial unit tests.
3. Fix the defect without weakening coverage, hiding failures, hardcoding results or bypassing gates. Run the test again and relevant broader checks.

**Exit:** Evidence of intended failure before and pass after, or a documented blocker. **Example:** An allocation losing a cent fails a sum-in-cents assertion before correction and passes afterward.
