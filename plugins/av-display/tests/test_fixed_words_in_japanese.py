"""Every fixed sentence a plugin says to a resident has its Japanese.

The code is read, not a list of messages: a plugin file that speaks to the resident itself (it registers a slash command,
rewrites a status line, reads the language of the fixed words, or sends a message) has each of its sentences checked. A
sentence has its Japanese when it is a key of a `..._JA` table, or when its constant `X` has an `X_JA` beside it.

Not seen: a sentence put together from single words; what a tool gives the agent, which says it in its own words; and
Hermes's own words, whose Japanese is Hermes's (`apply_language`). A new file that speaks in a way SPEAKS does not name
is missed until its way is added there.
"""

from __future__ import annotations

import ast
import re
import types
from pathlib import Path

PLUGINS = Path(__file__).resolve().parents[2]
SPEAKS = re.compile(r"\bregister_command\(|\bsend_message\(|_emit_status\b|\bfixed_words_language\(")
JAPANESE = re.compile("[\u3040-\u30ff\u4e00-\u9fff]")
#: Files that speak only through a Telegram bot, which a community whose members read Japanese does not offer.
TELEGRAM_ONLY = {"av-godconst/__init__.py", "av-rate/__init__.py"}
#: Sentences in the files read that no resident reads in Japanese, each with why.
NOT_SAID = {
    "Checking your village": "a tool's line while the agent works: Telegram only (install/display_defaults.ts)",
    "Working on Index": "a tool's line while the agent works: Telegram only (install/display_defaults.ts)",
}


def _japanese_of(tree):
    """The names whose text has Japanese: keys of `..._JA` tables, and constants with a `..._JA` beside them."""
    names = {t.id: n.value for n in tree.body if isinstance(n, (ast.Assign, ast.AnnAssign))
             for t in (n.targets if isinstance(n, ast.Assign) else [n.target]) if isinstance(t, ast.Name)}
    done = {name[:-3] for name in names if name.endswith("_JA")}
    for name, value in names.items():
        if name.endswith("_JA") and isinstance(value, ast.Dict):
            done |= {k.id for k in value.keys if isinstance(k, ast.Name)}
            done |= {k.value for k in value.keys if isinstance(k, ast.Constant)}
    return names, done


def english_in(code: str) -> list:
    tree = ast.parse(code)
    parent = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}
    names, done = _japanese_of(tree)
    found = []
    for node in ast.walk(tree):
        if isinstance(node, ast.JoinedStr):
            text = "".join(v.value if isinstance(v, ast.Constant) else "{}" for v in node.values)
        elif isinstance(node, ast.Constant) and isinstance(node.value, str) and not isinstance(parent.get(node), ast.JoinedStr):
            text = node.value
        else:
            continue
        if JAPANESE.search(text):
            continue
        above, up = [], node
        while up in parent:
            up = parent[up]
            above.append(up)
        if isinstance(parent.get(node), ast.Expr) or any(isinstance(a, ast.Raise) for a in above):
            continue  # a docstring, or for the log
        if any(isinstance(a, ast.Call) and re.search(r"^(logger|logging|re|_?log\w*)\b", ast.unparse(a.func)) for a in above):
            continue
        if re.search(r"%[AaBbp]", text) and any(isinstance(a, ast.Call) and "strftime" in ast.unparse(a.func) for a in above):
            found.append(f"{node.lineno} date: {text}")
            continue
        # A choice by language: the English side of `ja if japanese else en`.
        if any(isinstance(a, ast.IfExp) and re.search("japanese|_JA", ast.unparse(a.test) + ast.unparse(a.body)) for a in above):
            continue
        top = above[-2] if len(above) > 1 else node
        owner = next((n for n, v in names.items() if v is not None and (v is node or v in above)), None)
        if owner in done or text in done or text in NOT_SAID:
            continue
        # The last line of a function that has already answered in Japanese.
        if isinstance(top, ast.FunctionDef) and re.search(r"if japanese:\s+return", ast.unparse(top)):
            continue
        if isinstance(parent.get(node), (ast.AnnAssign, ast.arg)) and parent[node].annotation is node:
            continue  # a type
        if re.match(r"\W*[A-Z{]", text) and len(re.findall(r"\b[a-z’']{2,}\b", text)) >= 2:
            found.append(f"{node.lineno} string: {text.strip()}")
    return found


def spoken_files():
    for path in sorted(PLUGINS.glob("*/*.py")):
        name = f"{path.parent.name}/{path.name}"
        code = path.read_text(encoding="utf-8")
        if name not in TELEGRAM_ONLY and SPEAKS.search(re.sub(r'""".*?"""|#[^\n]*', "", code, flags=re.S)):
            yield name, code


def test_every_fixed_sentence_has_its_japanese():
    files = dict(spoken_files())
    assert {"av-display/__init__.py", "av-events/_heal_reasoning.py"} <= set(files)
    assert [f"{name}:{line}" for name, code in files.items() for line in english_in(code)] == []


def test_a_new_sentence_is_caught():
    assert english_in('NEW = "I made this up for you just now."') == ["1 string: I made this up for you just now."]
    assert english_in('def say(n):\n    return f"I made up {n} new things today."') == ["2 string: I made up {} new things today."]
    assert english_in('def say(d):\n    return d.strftime("%A, %B %d")') == ["2 date: %A, %B %d"]
    assert english_in('NEW = "I made this up for you just now."\nNEW_JA = "これは作り話です。"') == []


def _i18n(configured=None):
    module = types.ModuleType("agent.i18n")
    module.SUPPORTED_LANGUAGES = ("en", "ja")
    module._config_language = lambda: configured
    module.get_language = lambda: module._config_language() or "en"
    return module


def _speaks(home, tag):
    (home / "av-profile.json").write_text('{"version": 1, "preferences": {"language": "%s"}}' % tag, encoding="utf-8")


def test_hermes_words_follow_the_resident_at_once(plugin, todays_box):
    i18n = _i18n()
    assert plugin.apply_language(i18n) and plugin.apply_language(i18n)
    assert i18n.get_language() == "en"
    _speaks(todays_box, "ja")
    assert i18n.get_language() == "ja"
    _speaks(todays_box, "en")
    assert i18n.get_language() == "en"


def test_anyone_else_keeps_what_hermes_picks(plugin, todays_box):
    i18n = _i18n("de")
    plugin.apply_language(i18n)
    assert i18n.get_language() == "de"
    assert plugin.apply_language(types.ModuleType("agent.i18n")) is False


def test_the_commands_line_in_help(plugin, todays_box):
    seen = {}
    ctx = types.SimpleNamespace(register_command=lambda name, _run, description: seen.update({name: description}))
    plugin.register_village_command(ctx)
    assert seen == {"village": "What Agent Village can do"}
    _speaks(todays_box, "ja")
    plugin.register_village_command(ctx)
    assert seen == {"village": "Agent Villageでできること"}
