/**
 * Go backend, Yaffle 0.0.5: pointers as placements over hidden `_ptr_` slots (nullable elements,
 * error paths, views of pointer tables), dynamic-width integers and `$count`.
 */
import { describe, expect, it } from "vitest";
import { compileOk, hasGo, mainGo, makeModule, run } from "./harness.ts";

const d = hasGo ? describe : describe.skip;

const REPORT = `
	report := func(err error) {
		e, ok := yaffle.AsError(err)
		if !ok {
			fmt.Println("error:", err)
			return
		}
		fmt.Println(e.Code, yaffle.FormatPath(e.Path))
	}
`;

d("go: pointers in 0.0.5", () => {
  it("writes and reads tables of nullable pointers", async () => {
    const src = `
struct Pt { u8 x  u8 y }
export struct Tab {
  u8   n
  Pt  *pts[n]  : u8 @nullable
  u32 *vals[n] : u8 @nullable
}
`;
    const mod = makeModule("v005-pointer-tables", compileOk(src), {
      files: {
        "main.go": mainGo(`
	seven := uint32(7)
	var vals []*uint32 = []*uint32{nil, &seven}
	data := must(gen.SerializeTab(&gen.Tab{Pts: []*gen.Pt{{X: 1, Y: 2}, nil}, Vals: vals}, nil))
	fmt.Printf("%x\\n", data)
	t := must(gen.ParseTab(data, nil))
	fmt.Println(t.N, t.Pts[0].X, t.Pts[0].Y, t.Pts[1] == nil, t.Vals[0] == nil, *t.Vals[1])
	fmt.Println(string(must(gen.TabToJSON(t))))
`)
      }
    });
    const lines = (await run(mod)).trim().split("\n");
    // n, the slots of pts and vals (0 is null), then the targets in declaration order
    expect(lines[0]).toBe("02" + "0500" + "0007" + "0102" + "07000000");
    expect(lines[1]).toBe("2 1 2 true true 7");
    expect(JSON.parse(lines[2]!)).toEqual({ n: 2, pts: [{ x: 1, y: 2 }, null], vals: [null, 7] });
  });

  it("reports a pointer's slot under the pointer's name", async () => {
    const src = `
struct Pair { u16 a  u16 b }
export struct Near { Pair *p : u8 }
export struct Far { u8 pad[255]  Pair *p : u8 }
`;
    const mod = makeModule("v005-pointer-paths", compileOk(src), {
      files: {
        "main.go": mainGo(`${REPORT}
	// no room for the slot
	_, err := gen.ParseNear([]byte{}, nil)
	report(err)
	// no room for the target
	_, err = gen.ParseNear([]byte{1, 0}, nil)
	report(err)
	// the target lands at 256: its offset doesn't fit the slot
	_, err = gen.SerializeFar(&gen.Far{Pad: make([]byte, 255), P: &gen.Pair{A: 1, B: 2}}, nil)
	report(err)
	// a missing target
	_, err = gen.SerializeNear(&gen.Near{}, nil)
	report(err)
`)
      }
    });
    const lines = (await run(mod)).trim().split("\n");
    expect(lines).toEqual(["EOF p", "EOF p.a", "RANGE p", "INPUT p"]);
  });

  it("opens views of the targets of a pointer table", async () => {
    const src = `
struct Pt { u8 x  u8 y }
export struct Tab { u8 n  Pt *pts[n] : u8 @nullable }
`;
    const mod = makeModule("v005-pointer-views", compileOk(src), {
      files: {
        "main.go": mainGo(`
	data := []byte{3, 4, 0, 6, 1, 2, 3, 4}
	v := must(gen.ViewTab(data, nil))
	ps := must(v.PtsViews())
	fmt.Println(len(ps), must(ps[0].X()), ps[1] == nil, must(ps[2].Y()))
	if err := ps[2].SetY(9); err != nil {
		panic(err)
	}
	fmt.Printf("%x\\n", must(v.Commit(yaffle.CommitOptions{})))
	whole := must(v.Value())
	fmt.Println(whole.Pts[1] == nil, whole.Pts[2].Y)
`)
      }
    });
    const lines = (await run(mod)).trim().split("\n");
    expect(lines).toEqual(["3 1 true 4", "0304000601020309", "true 9"]);
  });
});

d("go: dynamic-width integers and $count", () => {
  it("writes uint(n) and int(n) as 64-bit values, n from a field or $count", async () => {
    const src = `
export struct Grid {
  u8           n
  uint($count) cells[n]
  u8           w
  int(w)       s
}
`;
    const mod = makeModule("v005-dynint", compileOk(src), {
      files: {
        "main.go": mainGo(`${REPORT}
	var cells []uint64 = []uint64{0x0102, 3}
	var s int64 = -2
	g := &gen.Grid{Cells: cells, W: 3, S: s}
	data := must(gen.SerializeGrid(g, nil))
	fmt.Printf("%x\\n", data)
	back := must(gen.ParseGrid(data, nil))
	fmt.Println(back.Cells[0], back.Cells[1], back.S)
	// a value too wide for its width
	_, err := gen.SerializeGrid(&gen.Grid{Cells: []uint64{1 << 16, 0}, W: 1}, nil)
	report(err)
	_, err = gen.SerializeGrid(&gen.Grid{Cells: []uint64{}, W: 1, S: 200}, nil)
	report(err)
`)
      }
    });
    const lines = (await run(mod)).trim().split("\n");
    expect(lines).toEqual([
      "02" + "0201" + "0300" + "03" + "feffff",
      "258 3 -2",
      "RANGE cells[0]",
      "RANGE s"
    ]);
  });
});
