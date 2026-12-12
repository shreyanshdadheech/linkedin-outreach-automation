#!/usr/bin/env python3
"""SessionStart hook: choose Claude Code plugins per project, never globally.

The user's rule: plugins are installed but OFF globally, and are switched on only in the projects
that benefit from them. This hook is what makes that automatic. When a session starts in a real
project that has not had its plugins chosen yet, it hands Claude the policy plus a few cheap facts
about the project, so Claude can decide, enable the right plugins for that project alone, and
record the decision. After that the project has a .claude/plugin-policy.json and this hook says
nothing there again.

Deliberately silent (prints nothing) when:
  - the project already has a decision recorded,
  - the folder is not a project (home, /tmp, the temp folders headless `claude -p` runs use, ~/.claude),
  - anything at all goes wrong — a hook must never break session start.

Kept compatible with the system Python 3.9 (/usr/bin/python3), which is what the hook calls.
"""
import json
import os
import re
import sys
import tempfile

PROJECT_MARKERS = [
    ".git", "package.json", "pyproject.toml", "requirements.txt", "setup.py", "Cargo.toml",
    "go.mod", "pubspec.yaml", "Gemfile", "composer.json", "app.json", "Package.swift",
    "build.gradle", "pom.xml", "Makefile", "CLAUDE.md",
]
SKIP_DIRS = {
    "node_modules", ".git", "dist", "build", "out", "release", "coverage", ".next", ".expo",
    "venv", ".venv", "__pycache__", ".claude", ".agents", "graphify-out", "Pods", "vendor", "target",
}
SOURCE_EXT = {
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".go", ".rs", ".swift", ".kt", ".java",
    ".rb", ".php", ".dart", ".vue", ".svelte", ".c", ".cpp", ".cs",
}


def silent():
    sys.exit(0)


def is_non_project(path):
    home = os.path.expanduser("~")
    real = os.path.realpath(path)
    temps = {os.path.realpath(p) for p in (tempfile.gettempdir(), "/tmp", "/private/tmp", "/var/folders", "/private/var/folders")}
    if real in (os.path.realpath(home), "/"):
        return True
    if any(real == t or real.startswith(t + os.sep) for t in temps):
        return True
    if real.startswith(os.path.realpath(os.path.join(home, ".claude"))):
        return True
    return not any(os.path.exists(os.path.join(real, m)) for m in PROJECT_MARKERS)


def project_signals(root):
    """A few cheap facts, so the decision does not cost a codebase tour."""
    facts = []
    pkg_path = os.path.join(root, "package.json")
    if os.path.exists(pkg_path):
        try:
            pkg = json.load(open(pkg_path))
            deps = set((pkg.get("dependencies") or {}).keys()) | set((pkg.get("devDependencies") or {}).keys())
            notable = [d for d in sorted(deps) if d in {
                "electron", "react", "react-dom", "next", "vue", "svelte", "vite", "expo", "react-native",
                "@anthropic-ai/sdk", "@anthropic-ai/claude-agent-sdk", "playwright", "@playwright/test",
                "express", "fastify", "tailwindcss",
            }]
            facts.append("package.json dependencies of note: " + (", ".join(notable) or "none of the usual frameworks"))
        except Exception:
            facts.append("package.json present (unreadable)")
    for marker, label in (("pyproject.toml", "Python project"), ("requirements.txt", "Python requirements"),
                          ("app.json", "app.json (Expo/React Native?)"), ("pubspec.yaml", "Flutter"),
                          ("Cargo.toml", "Rust"), ("go.mod", "Go")):
        if os.path.exists(os.path.join(root, marker)):
            facts.append(label)
    git_cfg = os.path.join(root, ".git", "config")
    if os.path.exists(git_cfg):
        try:
            facts.append("git repo, GitHub remote: " + ("yes" if re.search(r"github\.com", open(git_cfg).read()) else "no"))
        except Exception:
            facts.append("git repo")
    else:
        facts.append("not a git repo")
    count, visited = 0, 0
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS and not d.startswith(".")]
        for f in filenames:
            visited += 1
            if os.path.splitext(f)[1] in SOURCE_EXT:
                count += 1
        if visited > 5000:
            facts.append("source files: over %d (stopped counting)" % count)
            break
    else:
        facts.append("source files (excluding build/vendor folders): %d" % count)
    return facts


def installed_plugins():
    try:
        data = json.load(open(os.path.expanduser("~/.claude/plugins/installed_plugins.json")))
        return sorted(data.get("plugins", {}).keys())
    except Exception:
        return []


POLICY = """PLUGIN POLICY (the user's standing instruction). Plugins are installed but OFF globally; they are enabled only per project, where they genuinely help. This project has not had its plugins chosen yet. Before starting on the user's first request in this session:

1. Decide from the facts below (look further only if they are not enough).
2. Use this guide:
   - ponytail@ponytail: any project where code gets written (cuts code and tokens). Skip for docs, data or notes folders.
   - superpowers@claude-plugins-official: multi-file software with ongoing feature work (debugging, verification, planning). Skip for small scripts.
   - frontend-design@claude-plugins-official: projects with a UI (React, Vue, Svelte, HTML/CSS, React Native).
   - playwright@claude-plugins-official: web apps that need browser checks. It is set up for Google Chrome, which is NOT installed on this Mac, so only enable it once Chrome is installed.
   - code-review@claude-plugins-official: git repos that use GitHub pull requests.
   - expo@claude-plugins-official: Expo / React Native apps.
   - document-skills, example-skills, claude-api (all @anthropic-agent-skills): only if the project produces Word/Excel/PowerPoint/PDF files, builds skills or MCP servers, or calls the Anthropic API/SDK. Each currently loads the whole 19-skill collection, so enable at most ONE.
   - Graphify (a tool, not a plugin): codebases with roughly 30+ source files or several modules. Run `~/.local/bin/graphify install --project --platform claude`, write a .graphifyignore excluding build output, vendor and tooling folders, pin the two hook commands in .claude/settings.json to the full path ~/.local/bin/graphify, then build with `~/.local/bin/graphify update . --no-cluster && ~/.local/bin/graphify cluster-only . --no-label` (local parsing only, no tokens).
3. Enable each chosen plugin for this project only: `claude plugin enable <plugin> --scope local`. Never use --scope user.
4. Record the decision in .claude/plugin-policy.json, e.g. {"decided": "YYYY-MM-DD", "enabled": [...], "graphify": true, "reasons": {"<plugin>": "<why>"}}. Write it even when nothing is enabled, so this is not asked again.
5. Tell the user in one or two lines what you enabled and why, and that plugins load from the next session (restart Claude Code).

Skip all of this in non-interactive runs (claude -p) and when the request has nothing to do with this project."""


def main():
    try:
        payload = json.load(sys.stdin) if not sys.stdin.isatty() else {}
    except Exception:
        payload = {}
    root = payload.get("cwd") or os.getcwd()
    if is_non_project(root):
        silent()
    if os.path.exists(os.path.join(root, ".claude", "plugin-policy.json")):
        silent()
    facts = project_signals(root)
    context = POLICY + "\n\nPROJECT FACTS (" + os.path.basename(os.path.realpath(root)) + "):\n- " + "\n- ".join(facts)
    context += "\n\nINSTALLED PLUGINS: " + (", ".join(installed_plugins()) or "none")
    print(json.dumps({
        "systemMessage": "Plugins for this project haven't been chosen yet. Claude will pick and enable the right ones first.",
        "hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": context},
    }))


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception:
        sys.exit(0)
