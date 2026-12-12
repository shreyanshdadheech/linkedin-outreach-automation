# LinkedIn Outreach — start here

**Fresh clone, new Mac, or a different Claude Code account?** Follow `SETUP.md` first. It lists
everything git leaves out (dependencies, builds, plugins, the code map, app data, logins) and how
to get each one back.

Before working on this tool, read **`OVERVIEW.md`** — it's the single source of truth for what the
tool is, every feature, the architecture, safety limits, packaging, known issues, and planned work.
It exists so you don't have to re-derive context from the codebase or past chat history.

Then, as needed:
- **`FEATURES.md`** — a concise, complete feature map (a "context reducer"). Keep it updated whenever
  the user asks for a whole-tool feature markdown; don't start a parallel file.
- **`soul.md`** — the project's constitution. Read before changing behavior.
- **`rules.md`** — the "God rules".
- **`PACKAGING.md`** — build & distribution (`npm run pack:free`).

Gate every change on `npm run typecheck && npm test`. Keep `OVERVIEW.md` (architecture) and
`FEATURES.md` (feature inventory) updated whenever you add, change, or plan a feature.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
