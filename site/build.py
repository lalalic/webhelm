"""Build a static, crawlable site from the canonical README."""
import argparse
import html
import json
import shutil
from pathlib import Path
from urllib.parse import urlsplit
from xml.sax.saxutils import escape

from markdown_it import MarkdownIt
from ai_index import generate as agent_index

ROOT = Path(__file__).resolve().parent.parent
BASE = "https://webhelm.qili2.com/"
REPO = "https://github.com/lalalic/webhelm"
TITLE = "Browser Automation for AI Agents | WebHelm"
DESCRIPTION = "Mission-first browser automation for AI agents. Self-healing workflows, reusable Actions, concurrent sessions and human control."
MD = MarkdownIt("commonmark", {"html": False}).enable("table")


def render(source, home=False):
    tokens = MD.parse(source.read_text())
    for token in tokens:
        if token.type != "inline":
            continue
        for child in token.children or []:
            attr = {"link_open": "href", "image": "src"}.get(child.type)
            if not attr:
                continue
            value = child.attrGet(attr)
            if not value or urlsplit(value).scheme or value.startswith(("#", "//", "/")):
                continue
            if value.startswith("docs/images/"):
                target = BASE + value
            elif value == "README.zh-CN.md":
                target = BASE + "zh/"
            elif value == "README.md":
                target = BASE
            elif value == "PRIVACY.md":
                target = BASE + "webhelm-privacy/"
            else:
                target = REPO + "/blob/main/" + value
            child.attrSet(attr, target)
    if home:
        # One descriptive H1; the rest of the product copy remains README-owned.
        assert tokens[0].type == "heading_open"
        tokens[1].children[0].content = "Browser Automation for AI Agents"
    return MD.renderer.render(tokens, MD.options, {})


def page(title, description, path, body, lang="en", home=False):
    url = BASE + path
    e = html.escape
    schema = ""
    if home:
        data = {"@context": "https://schema.org", "@type": "SoftwareApplication",
                "name": "WebHelm", "applicationCategory": "DeveloperApplication",
                "url": BASE, "sameAs": REPO, "description": description}
        schema = '<script type="application/ld+json">' + json.dumps(data) + "</script>"
    alternates = ""
    if path in ("", "zh/"):
        alternates = f'<link rel="alternate" hreflang="en" href="{BASE}"><link rel="alternate" hreflang="zh-CN" href="{BASE}zh/"><link rel="alternate" hreflang="x-default" href="{BASE}">'
    return f"""<!doctype html>
<html lang="{lang}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{e(title)}</title><meta name="description" content="{e(description)}">
<link rel="canonical" href="{url}">{alternates}
<meta property="og:type" content="website"><meta property="og:site_name" content="WebHelm">
<meta property="og:title" content="{e(title)}"><meta property="og:description" content="{e(description)}">
<meta property="og:url" content="{url}"><meta property="og:image" content="{BASE}webhelm.png"><link rel="icon" href="{BASE}webhelm.png"><meta name="twitter:card" content="summary">
<link rel="stylesheet" href="{BASE}style.css">{schema}
</head><body><header><nav aria-label="Main"><a class="brand" href="{BASE}">WebHelm</a>
<a href="{BASE}browser-automation/">Browser automation guide</a>
<a href="{BASE}self-healing-browser-automation/">Self-healing</a>
<a href="{BASE}pricing/">Pricing</a>
<a href="{REPO}">GitHub</a></nav></header>
<main>{body}</main><footer><a href="{BASE}webhelm-privacy/">WebHelm Privacy</a> · <a href="{BASE}llms.txt">Agent index</a> · <a href="{REPO}">Source on GitHub</a></footer></body></html>"""


def build(out):
    out.mkdir(parents=True, exist_ok=True)
    shutil.copytree(ROOT / "docs/images", out / "docs/images", dirs_exist_ok=True)
    shutil.copytree(ROOT / "site/privacy", out / "privacy", dirs_exist_ok=True)
    shutil.copyfile(ROOT / "site/style.css", out / "style.css")
    shutil.copyfile(ROOT / "site/BingSiteAuth.xml", out / "BingSiteAuth.xml")
    shutil.copyfile(ROOT / "site/google4cec20da2667b7c8.html", out / "google4cec20da2667b7c8.html")
    shutil.copyfile(ROOT / "runtime/extension/icons/webhelm-128.png", out / "webhelm.png")
    pages = [
        ("", TITLE, DESCRIPTION, render(ROOT / "README.md", home=True), "en"),
        ("zh/", "WebHelm | AI Agent 浏览器自动化", "以任务完成为目标的 AI Agent 浏览器自动化。", render(ROOT / "README.zh-CN.md"), "zh-CN"),
        ("browser-automation/", "What Is Browser Automation? A Guide for AI Agents | WebHelm",
         "Learn how browser automation works, how AI agents use it, and how to choose an automation approach.",
         render(ROOT / "site/browser-automation.md"), "en"),
        ("self-healing-browser-automation/", "Self-Healing Browser Automation for AI Agents | WebHelm",
         "Understand the browser automation recovery loop: detect failures, adapt safely, verify outcomes and involve humans when needed.",
         render(ROOT / "site/self-healing-browser-automation.md"), "en"),
        ("pricing/", "WebHelm Pricing | Free, Credits, Pro, Team and Custom Actions",
         "WebHelm is free and open source. Buy credits for paid Official Actions, join the Pro or Team waitlist, or order a Custom Action.",
         render(ROOT / "site/pricing.md"), "en"),
        ("webhelm-privacy/", "WebHelm Privacy Policy", "Privacy policy for WebHelm.", render(ROOT / "PRIVACY.md"), "en"),
    ]
    for path, title, description, body, lang in pages:
        folder = out / path
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "index.html").write_text(page(title, description, path, body, lang, home=not path))
    urls = "".join(f"<url><loc>{escape(BASE + p[0])}</loc></url>" for p in pages)
    (out / "sitemap.xml").write_text('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + urls + "</urlset>")
    (out / "llms.txt").write_text(agent_index(ROOT / "README.md"))
    (out / ".nojekyll").touch()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    build(parser.parse_args().out)
