"""Check the built artifact, including canonical URLs and local assets."""
import sys
from html.parser import HTMLParser
from pathlib import Path
from xml.etree import ElementTree

root = Path(sys.argv[1])
base = "https://webhelm.qili2.com/"

class Document(HTMLParser):
    def __init__(self, path):
        super().__init__()
        self.h1 = 0
        self.canonical = []
        self.feed(path.read_text())

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "h1":
            self.h1 += 1
        if tag == "link" and a.get("rel") == "canonical":
            self.canonical.append(a["href"])
        assert not (tag == "meta" and a.get("http-equiv") == "refresh")
        for attr in ("href", "src"):
            url = a.get(attr, "")
            if url.startswith(base):
                target = root / url[len(base):].split("#")[0]
                assert target.exists(), url

for route in ("", "zh/", "browser-automation/", "self-healing-browser-automation/", "pricing/", "webhelm-privacy/"):
    doc = Document(root / route / "index.html")
    assert doc.h1 == 1, route
    assert doc.canonical == [base + route], route
assert "Browser Automation for AI Agents" in (root / "index.html").read_text()
assert "Browser automation guide" in (root / "index.html").read_text()
assert "self-healing-browser-automation/" in (root / "index.html").read_text()
index = (root / "llms.txt").read_text()
assert "WebHelm is built around one goal:" in index
assert "not a measured success rate" in index
assert "https://github.com/lalalic/webhelm/blob/main/README.md" in index
assert "HealAgent" in (root / "index.html").read_text()
assert (root / "privacy/index.html").exists()
assert ElementTree.parse(root / "BingSiteAuth.xml").getroot().find("user").text
assert (root / "google4cec20da2667b7c8.html").read_text().strip() == "google-site-verification: google4cec20da2667b7c8.html"
assert len(ElementTree.parse(root / "sitemap.xml").getroot()) == 6
print("Pages SEO artifact checks passed")
assert "Join the Pro waitlist" in (root / "pricing/index.html").read_text()
assert "pricing/" in (root / "index.html").read_text()
