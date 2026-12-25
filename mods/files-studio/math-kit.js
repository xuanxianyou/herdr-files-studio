// Python (matplotlib mathtext) batch renderer for Markdown display formulas.
// Invoked as: python3 -c <MATH_PY> <spec.json> <outdir>
// Spec: { items: [{ index, name, tex, color, dpi, fontsize }] }
// Prints one JSON line: { ok: true, results: [{ index, ok, name, error? }] }
// or { ok: false, fatal: "..." } when matplotlib is unavailable/broken.
export const MATH_PY = `
import sys, json, os
def main():
    try:
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
    except Exception as e:
        print(json.dumps({"ok": False, "fatal": str(e)}))
        return
    try:
        with open(sys.argv[1], "r", encoding="utf-8") as f:
            spec = json.load(f)
    except Exception as e:
        print(json.dumps({"ok": False, "fatal": str(e)}))
        return
    outdir = sys.argv[2]
    plt.rcParams["mathtext.fontset"] = "cm"
    results = []
    for item in spec.get("items", []):
        try:
            tex = item.get("tex", "")
            color = item.get("color", "#000000")
            dpi = int(item.get("dpi", 192))
            fontsize = float(item.get("fontsize", 15))
            fig = plt.figure(figsize=(0.01, 0.01))
            fig.patch.set_alpha(0.0)
            fig.text(0, 0, "$" + tex + "$", fontsize=fontsize, color=color)
            out = os.path.join(outdir, item["name"])
            fig.savefig(out, dpi=dpi, transparent=True, bbox_inches="tight", pad_inches=0.06)
            plt.close(fig)
            results.append({"index": item.get("index", 0), "ok": True, "name": item["name"]})
        except Exception as e:
            try:
                plt.close("all")
            except Exception:
                pass
            results.append({"index": item.get("index", 0), "ok": False, "error": str(e)})
    print(json.dumps({"ok": True, "results": results}))
if __name__ == "__main__":
    main()
`;
