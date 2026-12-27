import sys, pymupdf, os
src = sys.argv[1]
outdir = sys.argv[2]
os.makedirs(outdir, exist_ok=True)
doc = pymupdf.open(src)
paths = []
for i, page in enumerate(doc):
    pix = page.get_pixmap(dpi=180)
    p = os.path.join(outdir, f"page{i+1}.png")
    pix.save(p)
    paths.append(p)
    print("saved", p, pix.width, "x", pix.height)
print("PAGES", doc.page_count)
