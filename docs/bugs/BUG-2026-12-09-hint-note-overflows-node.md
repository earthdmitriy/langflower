---
kind: bug
owner: ui
covers:
    - 'packages/ui/src/app/components/lf-inline-field.component.ts'
status: current
date: 2026-12-09
flaw: layout
package: ui
fixed: yes
---

# BUG-2026-12-09 — a long Hint note spills out of its node

| Field               | Value                                                                                                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Date**            | 2026-12-09                                                                                                                                                                                                    |
| **Area**            | ui · canvas                                                                                                                                                                                                   |
| **Symptom**         | The markdown preview of a Hint node with a long note drew past the bottom of the node box and over the canvas below it; it did not scroll.                                                                    |
| **Repro**           | Put a README-length note into a Hint node and leave the node at its default height.                                                                                                                           |
| **Root cause**      | A filled inline field sits in a flex column whose ancestors use `min-height: min-content`. The preview's min-content height is its whole text, so the row grew to the text and the node body clipped nothing. |
| **Fix**             | `lf-inline-field`: a filled preview gets `contain: size`, `flex: 1 1 auto` and `height: 100%`, so its text no longer counts toward the row's min-content; it takes the row's height and scrolls inside it.    |
| **Design flaw**     | The fill layout let content size the container it was meant to fill.                                                                                                                                          |
| **Regression test** | none — the overflow depends on real layout, which jsdom does not compute; checked in the browser.                                                                                                             |
