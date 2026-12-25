// PDFKit page renderer run through `osascript -l JavaScript -e <script>`.
// Approach adapted from gsydler/herdr-cria's file-preview/pdf-render.js (Apache-2.0);
// see NOTICE.md. Arguments: <file> <outdir> <key> <from> <to> <width>; from is
// inclusive and to exclusive, both zero-based page indexes. Prints one JSON line:
// { ok: true, total, pages: [{ index, page, file, width, height }] } or { ok: false, error }.
export const PDF_JXA = `
ObjC.import("PDFKit");
ObjC.import("AppKit");
function run(argv) {
  try {
    var file = argv[0], outdir = argv[1], key = argv[2];
    var from = Math.max(0, parseInt(argv[3], 10) || 0);
    var to = parseInt(argv[4], 10);
    var width = Math.max(120, parseInt(argv[5], 10) || 900);
    var doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(file));
    if (!doc || doc.isNil()) return JSON.stringify({ ok: false, error: "Cannot open PDF" });
    if (doc.isLocked) return JSON.stringify({ ok: false, error: "PDF is password protected" });
    var total = parseInt(String(doc.pageCount), 10) || 0;
    if (!to || to > total) to = total;
    if (from > total) from = total;
    var pages = [];
    for (var i = from; i < to; i++) {
      var page = doc.pageAtIndex(i);
      if (!page || page.isNil()) continue;
      var bounds = page.boundsForBox($.kPDFDisplayBoxMediaBox);
      var pw = bounds.size.width, ph = bounds.size.height;
      if (!(pw > 0) || !(ph > 0)) continue;
      var h = width * ph / pw;
      var img = page.thumbnailOfSizeForBox($.NSMakeSize(width, h), $.kPDFDisplayBoxMediaBox);
      if (!img || img.isNil()) continue;
      var tiff = img.TIFFRepresentation;
      if (!tiff || tiff.isNil()) continue;
      var rep = $.NSBitmapImageRep.imageRepWithData(tiff);
      if (!rep || rep.isNil()) continue;
      var png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
      if (!png || png.isNil()) continue;
      var name = "pdf-" + key + "-p" + i + ".png";
      if (!png.writeToFileAtomically(outdir + "/" + name, true)) {
        return JSON.stringify({ ok: false, error: "Cannot write page " + (i + 1) });
      }
      pages.push({ index: i, page: i + 1, file: name, width: width, height: Math.round(h) });
    }
    if (!pages.length) return JSON.stringify({ ok: false, total: total, error: total ? "PDFKit rendered no pages" : "PDF has no pages" });
    return JSON.stringify({ ok: true, total: total, pages: pages });
  } catch (e) {
    return JSON.stringify({ ok: false, error: String(e) });
  }
}
`;
