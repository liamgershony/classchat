"""Bundle ClassChat into ONE file (ClassChat.html) that works when opened straight from a computer.

Why: some school networks block website hosts like github.io. A single .html file can be
shared through Teams, email or OneDrive and opened by double-clicking it, so no hosting is needed.

Run:  python3 build.py
"""
from pathlib import Path

here = Path(__file__).parent
html = (here / "index.html").read_text()
css = (here / "style.css").read_text()
check_js = (here / "check.js").read_text()
app_js = (here / "app.js").read_text()

for name, code in [("check.js", check_js), ("app.js", app_js)]:
    assert "</script" not in code, f"{name} contains </script, which would break inlining"

replacements = {
    '<link rel="stylesheet" href="style.css">': f"<style>\n{css}</style>",
    '<script src="check.js"></script>': f"<script>\n{check_js}</script>",
    '<script type="module" src="app.js"></script>': f'<script type="module">\n{app_js}</script>',
}
for old, new in replacements.items():
    assert html.count(old) == 1, f"expected exactly one {old!r} in index.html"
    html = html.replace(old, new)

banner = "<!-- ClassChat, bundled into one file by build.py. Edit index.html / style.css / check.js / app.js instead. -->\n"
out = here / "ClassChat.html"
out.write_text(html.replace("<!DOCTYPE html>\n", "<!DOCTYPE html>\n" + banner, 1))
print(f"wrote {out.name} ({out.stat().st_size // 1024} KB)")
