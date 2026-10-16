# Frozen catalog hub

`pre-split-index.html` is this repository's `docs/tasks/index.html` as it stood before commit
`06e29bd` split the catalog into one page per milestone (`git show 06e29bd~1:docs/tasks/index.html`).
It is kept verbatim as a single-page hub carrying nine milestones, their groups and task rows, the
ad-hoc section and the header metadata, so the parser and badge-mutation tests have a large real
catalog that does not change when the live docs do.

Do not edit it to match the live catalog; the tests pin the values it holds.
