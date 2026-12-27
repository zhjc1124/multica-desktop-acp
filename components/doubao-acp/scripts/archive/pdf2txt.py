import sys, pymupdf, io
src = sys.argv[1]
dst = sys.argv[2] if len(sys.argv) > 2 else (src + ".txt")
doc = pymupdf.open(src)
parts = []
for i, page in enumerate(doc):
    parts.append(f"\n===== PAGE {i+1} =====\n" + page.get_text("text"))
text = "\n".join(parts)
with io.open(dst, "w", encoding="utf-8") as f:
    f.write(text)
print("pages", doc.page_count, "chars", len(text), "->", dst)
print(text[:2000])
